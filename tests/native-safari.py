import datetime, json, os, re, socket, subprocess, time, urllib.request, uuid
from selenium import webdriver
from selenium.webdriver.common.by import By
from selenium.webdriver.common.actions.action_builder import ActionBuilder
from selenium.webdriver.common.actions.pointer_input import PointerInput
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
    def press(element):
        if not os.getenv('IOS_SIMULATOR_UDID'):
            element.click()
            return
        x,y=driver.execute_script("""const e=arguments[0];e.scrollIntoView({block:'center'});
            const r=e.getBoundingClientRect();return [Math.round(r.x+r.width/2),Math.round(r.y+r.height/2)];""",element)
        a=ActionBuilder(driver,mouse=PointerInput('touch','finger'))
        a.pointer_action.move_to_location(x,y);a.pointer_action.pointer_down();a.pointer_action.pause(.1);a.pointer_action.pointer_up();a.perform()
    def click(k):
        wait.until(lambda d: el(k).is_displayed() and el(k).is_enabled()); press(el(k))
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
        Select(el('start')).select_by_value(str(s)); Select(el('end')).select_by_value(str(s+15))
    def open_own():
        press(wait.until(lambda d: next((e for e in d.find_elements(By.CSS_SELECTOR,'button.mine') if e.is_displayed() and name in e.get_attribute('title')),False)))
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
        driver.get(base+'/timeline');click('next');click('new')
        s=pick(day); moved=pick(dest)
        wait.until(lambda d: el('booking-dialog').is_displayed())
        if el('saved-name').is_displayed():
            Select(el('saved-name')).select_by_value('')
        field=wait.until(lambda d: el('custom-name') if el('custom-name').is_displayed() and el('custom-name').is_enabled() else False)
        press(field)
        wait.until(lambda d: d.switch_to.active_element==field)
        field.send_keys(name)
        fill(day,s)
        confirm('Booking confirmed.')
        wait.until(lambda d: find(day) and find(day)['start_min']==s);print('Safari created and shared',flush=True)
        open_own();click('edit');fill(dest,moved);confirm('Booking rescheduled.')
        wait.until(lambda d: find(dest) and find(dest)['start_min']==moved and not find(day))
        print('Safari rescheduled across weeks',flush=True)
        open_own();click('cancel');confirm('Booking cancelled.')
        wait.until(lambda d: not find(dest));print('Safari cancelled and released the slot',flush=True)
    except Exception:
        if driver.current_url.startswith(base):
            print('UI at failure', driver.execute_script("""const q=id=>document.getElementById(id);
                const facts=id=>{const e=q(id),r=e.getBoundingClientRect();return [e.disabled,r.x,r.y,r.width,r.height]};
                return {open:q('booking-dialog').open, focus:document.activeElement.id,
                  title:q('dialog-title').textContent, error:q('dialog-error').textContent, field:facts('custom-name'),
                  newButton:facts('new'), submit:facts('submit'), viewport:[innerWidth,innerHeight]};"""),flush=True)
            driver.save_screenshot('mobile-failure.png')
        raise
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
    check()
finally:
    if service: subprocess.run(['sudo','networksetup','-setsecurewebproxystate',service,'off'],check=True)
