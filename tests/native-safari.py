import datetime, json, os, re, socket, subprocess, time, urllib.request, uuid
from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.safari.options import Options
from selenium.webdriver.support.ui import Select, WebDriverWait

base = 'https://l105-hood-booking.vercel.app'
proxy = os.getenv('BOOKING_TEST_PROXY')
route = '' if not proxy else proxy
opener = urllib.request.build_opener(urllib.request.ProxyHandler({'https': route} if route else {}))
service = None

def system_proxy():
    global service
    interface = re.search(r'interface: (\S+)', subprocess.check_output(['route','-n','get','default'], text=True)).group(1)
    lines = subprocess.check_output(['networksetup','-listnetworkserviceorder'], text=True).splitlines()
    for i,line in enumerate(lines):
        if 'Device: '+interface+')' in line:
            service = re.sub(r'^\(\d+\)\s*', '', lines[i-1])
            break
    assert service
    subprocess.run(['sudo','networksetup','-setsecurewebproxy',service,'127.0.0.1','25345'],check=True)

def check():
    options = Options()
    if os.getenv('IOS_SIMULATOR_UDID'):
        options.set_capability('platformName','iOS')
        options.set_capability('safari:useSimulator',True)
        options.set_capability('safari:deviceUDID',os.environ['IOS_SIMULATOR_UDID'])
    driver = webdriver.Safari(options=options)
    wait = WebDriverWait(driver, 20)
    name = 'Release check ' + uuid.uuid4().hex[:12]
    today = datetime.datetime.now(datetime.timezone(datetime.timedelta(hours=8))).date()
    day, dest = [(today+datetime.timedelta(days=d)).isoformat() for d in ((102,109) if os.getenv('IOS_SIMULATOR_UDID') else (80,87))]
    el = lambda k: driver.find_element(By.ID,k)
    def activate(e):
        driver.execute_script("""const e=arguments[0]; e.scrollIntoView({block:'center'});
            e.dataset.qaClicks='0';e.addEventListener('click',()=>{e.dataset.qaClicks='1'}, {once:true})""",e)
        try: e.click()
        except Exception: pass
        for _ in range(6):
            try:
                if e.get_attribute('data-qa-clicks')=='1':return
            except Exception:return
            time.sleep(.12)
        print('SafariDriver touch missed '+str(e.get_attribute('id'))+'; using DOM activation',flush=True)
        driver.execute_script("arguments[0].click()",e)
    def click(k):
        wait.until(lambda d: el(k).is_displayed() and el(k).is_enabled())
        activate(el(k))
    def read_peer(d):
        with opener.open(base+'/api/bookings?start='+d,timeout=20) as r:return json.load(r)['bookings']
    def own_read(d):
        return driver.execute_async_script("const [day,done]=arguments;fetch('/api/bookings?start='+day,{cache:'no-store'}).then(r=>r.json()).then(r=>done(r.bookings)).catch(()=>done(null))",d)
    def find(d):
        return next((b for b in read_peer(d) if b['name']==name),None)
    def pick(d):
        entries=read_peer(d)
        return next(s for s in range(750,1425,15) if all(b['day']!=d or b['start_min']>=s+15 or b['end_min']<=s for b in entries))
    def fill(d,s):
        driver.execute_script("arguments[0].value=arguments[1]; arguments[0].dispatchEvent(new Event('change',{bubbles:true}))",el('date'),d)
        for key, val in [('start',s),('end',s+15)]:
            driver.execute_script("arguments[0].value=arguments[1];arguments[0].dispatchEvent(new Event('change',{bubbles:true}))",el(key),str(val))
    def open_own():
        activate(wait.until(lambda d: next((e for e in d.find_elements(By.CSS_SELECTOR,'button.mine') if e.is_displayed() and name in e.get_attribute('title')),False)))
    def confirm(k):
        click('submit')
        wait.until(lambda d: k in el('status').text)
        wait.until(lambda d: el('days').get_attribute('aria-busy')=='false')
    try:
        driver.get('https://www.cloudflare.com/cdn-cgi/trace')
        browser_ip=re.search(r'^ip=(\S+)',driver.find_element(By.TAG_NAME,'body').text,re.M).group(1)
        with opener.open('https://www.cloudflare.com/cdn-cgi/trace',timeout=20) as r:
            check_ip=re.search(r'^ip=(\S+)',r.read().decode(),re.M).group(1)
        if proxy:
            assert browser_ip==check_ip, 'Safari did not use the verified VPN exit'
        else:
            route_info=subprocess.check_output(['route','-n','get',socket.gethostbyname('l105-hood-booking.vercel.app')], text=True)
            assert re.search(r'interface: en\d+',route_info), 'Unexpected direct route to production'
            proxies=subprocess.check_output(['scutil','--proxy'],text=True)
            assert not re.search(r'(HTTPSEnable|ProxyAutoConfigEnable|SOCKSEnable)\s*:\s*1',proxies), 'Unexpected system proxy'
        print('Safari network route verified',flush=True)
        driver.get(base+'/timeline'); wait.until(lambda d: el('days').get_attribute('aria-busy')=='false' and d.find_elements(By.CSS_SELECTOR,'.timeline-grid')); click('new'); wait.until(lambda d: el('booking-dialog').is_displayed())
        s=pick(day); moved=pick(dest)
        if el('saved-name').is_displayed(): Select(el('saved-name')).select_by_value('')
        field=el('custom-name')
        try: field.send_keys(name)
        except Exception:
            print('Using DOM entry for simulator keyboard', flush=True)
            driver.execute_script("arguments[0].value=arguments[1];arguments[0].dispatchEvent(new Event('input',{bubbles:true}))",field,name)
        fill(day,s);confirm('Booking confirmed.')
        wait.until(lambda d: find(day) and find(day)['start_min']==s);print('Safari created and shared',flush=True)
        open_own();click('edit');fill(dest,moved);confirm('Booking rescheduled.')
        wait.until(lambda d: find(dest) and find(dest)['start_min']==moved and not find(day))
        print('Safari rescheduled across weeks',flush=True)
        open_own();click('cancel');confirm('Booking cancelled.')
        wait.until(lambda d: not find(dest));print('Safari cancelled and released the slot',flush=True)
    finally:
        try:
            if driver.current_url.startswith(base):
                for d in [day,dest]:
                    items=own_read(d)
                    assert isinstance(items,list)
                    for b in items:
                        if b['name']==name and b['mine']:
                            status=driver.execute_async_script("const [b,done]=arguments;fetch('/api/bookings',{method:'DELETE',headers:{'Content-Type':'application/json'},body:JSON.stringify({id:b.id,day:b.day,start:b.start_min,end:b.end_min})}).then(r=>done(r.status)).catch(()=>done(0))",b)
                            assert status==200 and not find(d)
        finally: driver.quit()
try:
    if proxy: system_proxy()
    for i in range(2):
        try: check(); break
        except Exception as exc:
            if i or 'session timed out while connecting' not in str(exc):raise
            subprocess.run(['xcrun','simctl','launch',os.environ['IOS_SIMULATOR_UDID'],'com.apple.mobilesafari'],check=False)
finally:
    if service: subprocess.run(['sudo','networksetup','-setsecurewebproxystate',service,'off'],check=True)
