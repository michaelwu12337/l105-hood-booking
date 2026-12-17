import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { chromium, devices, webkit } from 'playwright';

class BlobPreconditionFailedError extends Error {}
class BlobNotFoundError extends Error {}
const files = new Map();
const set = (path, entries) => files.set(path, { entries, etag: '"' + randomUUID() + '"' });
mock.module('@vercel/blob', { exports: {
  BlobPreconditionFailedError,
  BlobNotFoundError,
  async get(path) {
    const blob = files.get(path);
    return blob ? { stream: Response.json(blob.entries).body, blob: { etag: blob.etag } } : null;
  },
  async head() { throw Error('Unexpected metadata request for a strong ETag'); },
  async list({ prefix }) {
    return { blobs: [...files.keys()].filter(path => path.startsWith(prefix)).map(pathname => ({ pathname })) };
  },
  async put(path, body, options) {
    const current = files.get(path);
    if (current && (!options.allowOverwrite || current.etag !== options.ifMatch)) throw new BlobPreconditionFailedError();
    set(path, JSON.parse(body));
  }
} });
const { default: api } = await import('../api/bookings.js');
const local = new Date(Date.now() + 8 * 3600000);
local.setUTCDate(local.getUTCDate() + 7 - (local.getUTCDay() + 6) % 7);
const nextMonday = local.toISOString().slice(0, 10);
const nextTuesday = new Date(+local + 86400000).toISOString().slice(0, 10);
const followingMonday = new Date(+local + 7 * 86400000).toISOString().slice(0, 10);
const ownerToken = randomBytes(32).toString('hex');
const legacyOwner = createHash('sha256').update(ownerToken).digest('hex');
const { redirects, rewrites } = JSON.parse(await readFile(new URL('../vercel.json', import.meta.url)));
const routes = {
  '/timetable': ['timetable.html', 'text/html'],
  '/booking.css': ['booking.css', 'text/css'],
  '/booking.js': ['booking.js', 'text/javascript']
};

async function fixture(t) {
  files.clear();
  set('bookings/weeks/' + nextMonday + '.json', [
    { id: 'other', name: 'Sample member', owner: 'other-profile', day: nextMonday, start_min: 570, end_min: 660 },
    { id: 'legacy', name: 'QA', owner: legacyOwner, day: nextMonday, start_min: 675, end_min: 735 }
  ]);
  const directory = await mkdtemp(join(tmpdir(), 'l105-browser-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const key = join(directory, 'key.pem');
  const cert = join(directory, 'cert.pem');
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-x509', '-days', '1', '-nodes',
    '-keyout', key, '-out', cert, '-subj', '/CN=localhost'], { stdio: 'ignore' });

  const server = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
    try {
      const url = new URL(req.url, 'https://' + req.headers.host);
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (url.pathname === '/api/bookings') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const response = await api.fetch(new Request(url, {
          method: req.method, headers: req.headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {})
        }));
        const headers = Object.fromEntries(response.headers);
        if (response.headers.has('set-cookie')) headers['set-cookie'] = response.headers.getSetCookie();
        res.writeHead(response.status, headers).end(await response.text());
        return;
      }
      const redirect = redirects.find(rule => rule.source === url.pathname);
      if (redirect) return res.writeHead(redirect.permanent ? 308 : 307, { Location: redirect.destination }).end();
      const route = routes[rewrites.find(rule => rule.source === url.pathname)?.destination ?? url.pathname];
      if (!route) return res.writeHead(404).end();
      const [file, type] = route;
      res.setHeader('Content-Type', type + '; charset=utf-8');
      res.end(await readFile(new URL('../public/' + file, import.meta.url)));
    } catch (error) {
      console.error(error);
      res.writeHead(500).end('Fixture error');
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return 'https://127.0.0.1:' + server.address().port;
}

const button = (page, name) => page.getByRole('button', { name, exact: typeof name === 'string' });
const notice = (page, message) => page.getByRole('status').filter({ hasText: message }).waitFor();
const track = (page, day) => page.locator('.timeline-track[data-day="' + day + '"]');
const dialog = (page, name) => page.getByRole('dialog', { name, exact: true });

async function showNextWeek(page, url, path = '/timetable') {
  await page.goto(url + path);
  await button(page, 'Next week').click();
  if (path === '/timetable') await track(page, nextMonday).waitFor({ state: 'attached' });
}

async function atTime(page, day, minute) {
  const { x, y, width, height } = await track(page, day).boundingBox();
  return { x: x + width / 2, y: y + height * minute / 1440 };
}

async function dragTime(page, day, start, end) {
  const a = await atTime(page, day, start);
  const b = await atTime(page, day, end);
  await page.mouse.move(a.x, a.y);
  await page.mouse.down();
  await page.mouse.move(b.x, b.y, { steps: 8 });
  await page.locator('.draft').waitFor();
  await page.mouse.up();
}

async function openCancellation(page, booking) {
  await booking.click();
  await button(page, 'Cancel booking').click();
  await dialog(page, 'Cancel this booking?').waitFor();
  return button(page, 'Yes, cancel booking');
}

test('choose one booking name for a personal calendar on desktop and mobile', async t => {
  const url = await fixture(t);
  const legacyPath = 'bookings/weeks/' + nextMonday + '.json';
  set(legacyPath, [...files.get(legacyPath).entries, {
    id: 'same-browser', name: 'Chloe', owner: legacyOwner, day: nextMonday, start_min: 750, end_min: 810
  }]);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const options of [{ viewport: { width: 1240, height: 950 } }, devices['Pixel 7']]) {
    const context = await browser.newContext({ ...options, ignoreHTTPSErrors: true });
    await context.addCookies([{ name: '__Host-l105', value: ownerToken, url, secure: true, httpOnly: true, sameSite: 'Lax' }]);
    const page = await context.newPage();
    await page.goto(url + (options.hasTouch ? '/' : '/timetable'));
    await button(page, 'Subscribe to my bookings').click();
    const setup = dialog(page, 'Subscribe to my bookings');
    const picker = setup.getByRole('combobox', { name: 'Booking name' });
    await picker.waitFor();
    const getLink = setup.getByRole('button', { name: 'Get calendar link' });
    assert.equal(await getLink.isDisabled(), true);
    assert.deepEqual(await picker.locator('option').allTextContents(), ['Select your name', 'Chloe', 'QA']);
    await picker.selectOption('QA');
    await getLink.click();
    const apple = setup.getByRole('link', { name: 'Apple Calendar' });
    await apple.waitFor();
    const link = setup.getByRole('textbox', { name: 'Private calendar link' });
    const href = await link.inputValue();
    assert.equal(await apple.getAttribute('href'), href.replace('https:', 'webcal:'));
    assert.match(await setup.getByRole('link', { name: 'Google Calendar' }).getAttribute('href'), /settings\/addbyurl$/);
    assert.equal(await setup.evaluate(element => element.scrollWidth <= element.clientWidth), true);
    const feed = await context.request.get(href, { headers: { cookie: '' } });
    assert.equal(feed.status(), 200);
    const ical = await feed.text();
    assert.match(ical, /X-WR-CALNAME:L105 Hood – QA/);
    assert.equal(ical.match(/BEGIN:VEVENT/g)?.length, 1);
    await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', { value: {
      async writeText(text) { window.copiedCalendarLink = text; }
    } }));
    await setup.getByRole('button', { name: 'Copy link' }).click();
    await setup.getByRole('status').filter({ hasText: 'Calendar link copied.' }).waitFor();
    assert.equal(await page.evaluate(() => window.copiedCalendarLink), href);
    await picker.selectOption('Chloe');
    assert.equal(await link.isVisible(), false);
    await getLink.click();
    await link.waitFor();
    assert.notEqual(await link.inputValue(), href);
    await setup.getByRole('button', { name: 'Close' }).click();
    await setup.waitFor({ state: 'hidden' });
    await context.close();
  }
});

for (const [engine, device] of [[chromium, 'Pixel 7'], [webkit, 'iPhone 15']]) {
  test(engine.name() + ' desktop and narrow touchscreen booking checklist', { timeout: 45000 }, async t => {
    const url = await fixture(t);
    const browser = await engine.launch();
    t.after(() => browser.close());
    const desktop = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1240, height: 950 } });
    await desktop.addCookies([{ name: '__Host-l105', value: ownerToken, url, secure: true, httpOnly: true, sameSite: 'Lax' }]);
    const owner = await desktop.newPage();
    const clientErrors = [];
    const watch = page => page.on('pageerror', error => clientErrors.push(error.message));
    watch(owner);
    await showNextWeek(owner, url);
    assert.equal(await owner.locator('.timeline-head .day:visible').count(), 7);
    await owner.locator('.timeline-scroll').evaluate(panel => {
      panel.scrollTop = panel.querySelector('.timeline-grid').offsetHeight * 8 / 24;
    });
    await dragTime(owner, nextMonday, 543, 602);
    await notice(owner, 'overlaps');
    assert.equal(await owner.locator('#booking-dialog').isVisible(), false);

    await dragTime(owner, nextTuesday, 603, 543);
    await dialog(owner, 'Confirm booking').waitFor();
    assert.equal(await owner.getByLabel('Date', { exact: true }).inputValue(), nextTuesday);
    assert.equal(await owner.getByLabel('Start (HKT)').inputValue(), '540');
    assert.equal(await owner.getByLabel('End (HKT)').inputValue(), '600');
    await owner.keyboard.press('Escape');
    await owner.locator('#booking-dialog').waitFor({ state: 'hidden' });
    assert.equal(await track(owner, nextTuesday).locator('.booking').count(), 0);

    await dragTime(owner, nextTuesday, 543, 603);
    await owner.getByLabel('Name on the calendar').fill('Máire Test');
    await button(owner, 'Book hood').click();
    const owned = button(owner, /Máire Test.*Your booking/);
    await owned.waitFor();

    const peer = await browser.newPage({ ignoreHTTPSErrors: true });
    watch(peer);
    await showNextWeek(peer, url);
    await button(peer, /Máire Test/).click();
    assert.equal(await button(peer, 'Cancel booking').isVisible(), true);
    assert.equal(await button(peer, 'Reschedule').isVisible(), true);
    assert.equal(await button(peer, 'Change name').isVisible(), true);
    await button(peer, 'Close').click();

    await owned.click();
    await button(owner, 'Reschedule').click();
    await owner.getByLabel('Date', { exact: true }).fill(nextMonday);
    await owner.getByRole('button', { name: 'Save new time' }).click();
    await owner.getByRole('alert').filter({ hasText: 'This slot was just booked' }).waitFor();
    await owner.getByLabel('Date', { exact: true }).fill(followingMonday);
    await button(owner, 'Save new time').click();
    await notice(owner, 'Booking rescheduled.');
    await track(owner, followingMonday).locator('.booking.mine').waitFor();
    const history = owner.getByRole('region', { name: 'Weekly change history' });
    const totals = owner.getByRole('region', { name: 'Scheduled hood time' });
    const moveEntry = history.getByRole('listitem').filter({ hasText: 'Rescheduled · Máire Test' });
    await moveEntry.waitFor();
    assert.match(await moveEntry.innerText(), /09:00–10:00 HKT → .*09:00–10:00 HKT/);
    await totals.getByRole('row', { name: 'Máire Test 1 h 00 min' }).waitFor();
    await button(owner, 'Previous week').click();
    await moveEntry.waitFor();
    assert.equal(await totals.getByText('Máire Test').count(), 0);
    await button(owner, 'Next week').click();
    await owned.waitFor();

    await (await openCancellation(owner, owned)).waitFor();
    await button(owner, 'Keep booking').click();
    await dialog(owner, 'Booking details').waitFor();
    await button(owner, 'Close').click();
    let finishAttempt;
    const pending = new Promise(resolve => { finishAttempt = resolve; });
    const interceptBadResponse = async route => {
      if (route.request().method() !== 'DELETE') return route.fallback();
      await pending;
      await route.fulfill({ status: 200, contentType: 'text/html', body: '<p>Unexpected response</p>' });
    };
    await owner.route('**/api/bookings', interceptBadResponse);
    const cancelButton = await openCancellation(owner, owned);
    await cancelButton.click();
    await owner.getByText('Cancelling booking…', { exact: true }).waitFor();
    assert.equal(await cancelButton.isEnabled(), false);
    finishAttempt();
    await owner.getByRole('alert').filter({ hasText: 'Could not confirm the change' }).waitFor();
    await owner.unroute('**/api/bookings', interceptBadResponse);

    await owner.route('**/api/bookings?start=*', route => route.fulfill({
      status: 503, json: { message: 'Simulated refresh failure' }
    }));
    await cancelButton.click();
    await notice(owner, 'Booking cancelled.');
    await history.getByText('Cancelled · Máire Test', { exact: true }).waitFor();
    await totals.getByText('No scheduled hood time this week.', { exact: true }).waitFor();
    await owned.waitFor({ state: 'detached' });
    await owner.unroute('**/api/bookings?start=*');
    await owner.getByRole('button', { name: 'This week' }).click();
    await button(owner, 'New booking').click();
    assert.equal(await owner.locator('#booking-dialog').getByLabel('Booking name').inputValue(), 'Máire Test');
    await button(owner, 'Close').click();

    await showNextWeek(peer, url, '/');
    const legacy = button(peer, /QA.*11:15–12:15 HKT/);
    await legacy.click();
    const legacyId = await legacy.getAttribute('data-booking-id');
    assert.ok(!(await legacy.getAttribute('aria-label')).includes('Your booking'));
    await button(peer, 'Change name').click();
    await dialog(peer, 'Change booking name').waitFor();
    assert.equal(await peer.getByLabel('Name on the calendar').inputValue(), 'QA');
    assert.equal(await peer.getByLabel('Date', { exact: true }).isVisible(), false);
    await peer.getByLabel('Name on the calendar').fill('Quality Check');
    await button(peer, 'Save name').click();
    const renamed = button(peer, /Quality Check.*11:15–12:15 HKT/);
    await renamed.waitFor();
    assert.equal(await renamed.getAttribute('data-booking-id'), legacyId);
    await notice(peer, 'Booking name changed to Quality Check.');
    await renamed.click();
    await button(peer, 'Reschedule').click();
    await peer.getByLabel('Date', { exact: true }).fill(followingMonday);
    await button(peer, 'Save new time').click();
    await notice(peer, 'Booking rescheduled.');
    assert.equal(await renamed.getAttribute('data-booking-id'), legacyId);
    await (await openCancellation(peer, renamed)).click();
    await notice(peer, 'Booking cancelled.');
    await renamed.waitFor({ state: 'detached' });
    await peer.close();

    const phone = await browser.newContext({ ...devices[device], ignoreHTTPSErrors: true });
    const mobile = await phone.newPage();
    watch(mobile);
    await showNextWeek(mobile, url);
    assert.equal(await mobile.locator('.timeline-head .day:visible').count(), 1);
    assert.equal(await mobile.locator('#day-picker button:visible').count(), 7);
    assert.equal(await mobile.evaluate(() => document.documentElement.scrollWidth === innerWidth), true);
    await mobile.locator('#day-picker button[data-day="' + nextTuesday + '"]').click();
    await button(mobile, '09:00').click();
    const a = await atTime(mobile, nextTuesday, 546);
    const b = await atTime(mobile, nextTuesday, 602);
    if (engine === chromium) {
      await button(mobile, 'Drag to select').click();
      const session = await phone.newCDPSession(mobile);
      await session.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [a] });
      for (let i = 1; i <= 8; i++) {
        await session.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [
          { x: a.x, y: a.y + (b.y - a.y) * i / 8 }
        ] });
      }
      await session.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      await mobile.touchscreen.tap(a.x, a.y);
    }
    await dialog(mobile, 'Confirm booking').waitFor();
    assert.equal(await mobile.getByLabel('Start (HKT)').inputValue(), '540');
    assert.equal(await mobile.getByLabel('End (HKT)').inputValue(), engine === chromium ? '600' : '555');
    assert.deepEqual(clientErrors, []);
  });
}

for (const path of ['/timetable', '/']) {
  test('week navigation waits for matching data and recovers with manual refresh on ' + path, async t => {
    const url = await fixture(t);
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ ignoreHTTPSErrors: true });
    await showNextWeek(page, url, path);
    const newBooking = button(page, 'New booking');
    await button(page, /Sample member/).waitFor({ state: 'attached' });
    const previousLabel = await page.locator('#week').textContent();
    const timeline = page.locator('.timeline-scroll');
    let scrollTop;
    if (path === '/timetable') {
      await button(page, '09:00').click();
      scrollTop = await timeline.evaluate(element => element.scrollTop);
    }
    let release;
    const hold = new Promise(resolve => { release = resolve; });
    const offlineWeek = async route => {
      const request = route.request();
      if (request.method() !== 'GET' || new URL(request.url()).searchParams.get('start') !== followingMonday) return route.fallback();
      await hold;
      await route.fulfill({ status: 503, json: { message: 'Offline week' } });
    };
    await page.route('**/api/bookings?start=*', offlineWeek);
    await button(page, 'Next week').click();
    await page.getByText('Loading bookings…', { exact: true }).waitFor();
    assert.notEqual(await page.locator('#week').textContent(), previousLabel);
    assert.equal(await newBooking.isDisabled(), true);
    assert.equal(await page.locator('#days [data-booking-id], #day-picker button').count(), 0);
    release();
    await notice(page, 'Offline week');
    assert.equal(await newBooking.isDisabled(), true);
    await page.unroute('**/api/bookings?start=*', offlineWeek);
    await button(page, 'Refresh').click();
    await newBooking.click();
    assert.equal(await page.locator('#date').inputValue(), followingMonday);
    assert.equal(await page.locator('#status').isVisible(), false);
    if (path === '/timetable') assert.equal(await timeline.evaluate(element => element.scrollTop), scrollTop);
    await button(page, 'Close').click();
    await button(page, 'Previous week').click();
    await button(page, /Sample member/).waitFor({ state: 'attached' });
    assert.equal(await page.locator('#week').textContent(), previousLabel);
    await button(page, 'This week').click();
    await button(page, 'Previous week').click();
    await page.locator('#days[aria-busy="false"]').waitFor();
    assert.equal(await newBooking.isDisabled(), true);
  });
}


test('old timetable URL redirects and the Hong Kong clock follows the displayed date', async t => {
  const url = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ ignoreHTTPSErrors: true, viewport: { width: 1200, height: 900 } });
  await page.clock.install({ time: new Date('2026-12-04T03:37:45Z') });
  await page.clock.pauseAt(new Date('2026-12-04T03:37:50Z'));
  await page.goto(url + '/timeline');
  assert.equal(page.url(), url + '/timetable');
  await page.locator('h2#week').waitFor();
  await page.locator('.timeline-grid').waitFor();
  assert.deepEqual(await page.locator('.jumps button').allTextContents(), ['09:00', 'Now']);
  await button(page, '09:00').click();
  assert.ok(await page.locator('.timeline-scroll').evaluate(panel =>
    Math.abs(panel.scrollTop - panel.querySelector('.timeline-grid').offsetHeight * 9 / 24) < 1
  ));

  const line = page.locator('#current-time');
  const label = line.locator('time');
  await label.waitFor();
  assert.equal(await label.textContent(), '11:37');
  assert.equal(await label.getAttribute('datetime'), '2026-12-04T11:37+08:00');
  assert.ok(Math.abs(await line.evaluate(element => parseFloat(element.style.top)) - 697 / 1440 * 100) < 0.001);
  await page.clock.runFor(11000);
  assert.equal(await label.textContent(), '11:38');

  await button(page, 'Next week').click();
  await page.locator('#days[aria-busy="false"] .timeline-grid').waitFor();
  assert.equal(await label.isVisible(), false);
  await button(page, 'Now').click();
  await label.waitFor();
  const scrollBox = await page.locator('.timeline-scroll').boundingBox();
  const labelBox = await label.boundingBox();
  assert.ok(labelBox.y >= scrollBox.y && labelBox.y < scrollBox.y + scrollBox.height);

  await page.setViewportSize({ width: 390, height: 820 });
  await page.locator('#day-picker [data-day="2026-12-05"]').click();
  assert.equal(await label.isVisible(), false);
  await button(page, 'Now').click();
  await label.waitFor();
  assert.equal(await page.locator('#day-picker button[aria-pressed="true"]').getAttribute('data-day'), '2026-12-04');

  await button(page, 'Horizontal').click();
  assert.equal(page.url(), url + '/');
  assert.equal(await page.locator('.timeline-head .day:visible').count(), 7);
  assert.ok(Math.abs(await line.evaluate(element => parseFloat(element.style.left)) - 698 / 1440 * 100) < 0.001);
  const marker = await line.evaluate(element => {
    const stroke = getComputedStyle(element, '::after');
    return [stroke.backgroundColor, stroke.backgroundImage, getComputedStyle(element).pointerEvents];
  });
  assert.deepEqual(marker, ['rgb(237, 69, 87)', 'none', 'none']);
  await button(page, 'Vertical').click();
  assert.equal(page.url(), url + '/timetable');
});


test('the shared total includes refreshes and saves without polling', async t => {
  const url = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const first = await browser.newPage({ ignoreHTTPSErrors: true });
  const second = await browser.newPage({ ignoreHTTPSErrors: true });
  second.setDefaultTimeout(5000);
  await second.clock.install();
  const requests = [];
  second.on('request', request => {
    if (new URL(request.url()).pathname === '/api/bookings') requests.push(request.method());
  });
  await showNextWeek(first, url);
  await showNextWeek(second, url);
  const count = async (saved, refreshes) => {
    const total = saved + refreshes;
    const actions = total === 1 ? ' booking action' : ' booking actions';
    await second.getByText(total + actions + ' this week · ' + saved + ' saved · ' +
      refreshes + (refreshes === 1 ? ' refresh' : ' refreshes'), { exact: true }).waitFor();
  };
  await count(0, 0);
  await button(second, 'Refresh').click();
  await second.locator('#days[aria-busy="false"]').waitFor();
  await count(0, 1);

  for (const [page, name] of [[first, 'First browser'], [second, 'Second browser']]) {
    await button(page, 'New booking').click();
    await page.getByLabel('Date', { exact: true }).fill(nextTuesday);
    await page.getByLabel('Start (HKT)').selectOption('540');
    await page.getByLabel('End (HKT)').selectOption('600');
    await page.getByLabel('Name on the calendar').fill(name);
  }
  assert.deepEqual(requests, ['GET', 'GET', 'POST']);
  await button(first, 'Book hood').click();
  await notice(first, 'Booking confirmed.');
  await button(second, 'Book hood').click();
  await second.getByRole('alert').filter({ hasText: 'This slot was just booked' }).waitFor();
  assert.equal(await second.getByLabel('Name on the calendar').inputValue(), 'Second browser');
  assert.equal(await second.getByLabel('Start (HKT)').inputValue(), '540');
  await track(second, nextTuesday).getByText('First browser', { exact: true }).waitFor();
  await count(1, 1);
  await button(second, 'Close').click();

  await second.clock.fastForward(120000);
  await second.evaluate(() => {
    window.dispatchEvent(new Event('online'));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await button(second, '09:00').click();
  assert.deepEqual(requests, ['GET', 'GET', 'POST', 'POST']);
  await count(1, 1);

  const staleCancel = await openCancellation(second, button(second, /First browser/));
  const confirmedCancel = await openCancellation(first, button(first, /First browser/));
  await confirmedCancel.click();
  await notice(first, 'Booking cancelled.');
  await staleCancel.click();
  await second.getByRole('alert').filter({ hasText: 'already been cancelled' }).waitFor();
  assert.equal(await staleCancel.isDisabled(), true);
  await button(second, 'Close').click();
  await second.getByText('Cancelled · First browser', { exact: true }).waitFor();
  assert.equal(await track(second, nextTuesday).getByText('First browser', { exact: true }).count(), 0);
  await count(2, 1);
  await button(second, 'Refresh').click();
  await second.locator('#days[aria-busy="false"]').waitFor();
  await count(2, 2);
  assert.deepEqual(requests, ['GET', 'GET', 'POST', 'POST', 'DELETE', 'POST']);
  const fresh = await browser.newPage({ ignoreHTTPSErrors: true });
  fresh.setDefaultTimeout(5000);
  const freshRequests = [];
  fresh.on('request', request => {
    if (new URL(request.url()).pathname === '/api/bookings') freshRequests.push(request.method());
  });
  await fresh.goto(url);
  await fresh.getByText('4 booking actions this week · 2 saved · 2 refreshes', { exact: true }).waitFor();
  await fresh.reload();
  await fresh.getByText('5 booking actions this week · 2 saved · 3 refreshes', { exact: true }).waitFor();
  assert.deepEqual(freshRequests, ['GET', 'POST']);
});

test('bookings turn read-only on the Hong Kong clock and can be checked out while in progress', async t => {
  const url = await fixture(t);
  let serverTime = Date.parse(nextMonday + 'T11:14:45+08:00');
  t.mock.method(Date, 'now', () => serverTime);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  page.setDefaultTimeout(5000);
  await page.clock.install({ time: serverTime });
  await page.clock.pauseAt(serverTime + 5000);
  const requests = [];
  page.on('request', request => {
    if (new URL(request.url()).pathname === '/api/bookings') requests.push(request.method());
  });
  await page.goto(url + '/timetable');
  const past = button(page, /Sample member.*Past booking/);
  assert.equal(await past.evaluate(element => getComputedStyle(element).backgroundColor), 'rgb(241, 244, 249)');
  await past.click();
  for (const action of ['Reschedule', 'Cancel booking', 'Change name', 'Check out early']) {
    assert.equal(await button(page, action).isVisible(), false);
  }
  await button(page, 'Close').click();

  await button(page, /11:15–12:15.*QA|QA.*11:15–12:15/).click();
  assert.equal(await button(page, 'Reschedule').isVisible(), true);
  serverTime = Date.parse(nextMonday + 'T11:35:00+08:00');
  await page.clock.fastForward(21 * 60000);
  await page.locator('#dialog-summary').getByText('In progress', { exact: false }).waitFor();
  assert.equal(await button(page, 'Reschedule').isVisible(), false);
  assert.deepEqual(requests, ['GET']);
  await button(page, 'Check out early').click();
  await button(page, 'Confirm checkout').click();
  await notice(page, 'Checked out early.');
  await page.getByText('Checked out early · QA', { exact: true }).waitFor();
  assert.equal(await button(page, /QA.*11:15–11:35.*Past booking/).isVisible(), true);
  assert.deepEqual(requests, ['GET', 'PATCH']);
});

test('horizontal drag and layout switching preserve the week and bookings', async t => {
  const url = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  page.setDefaultTimeout(5000);
  await showNextWeek(page, url, '/');
  const lane = track(page, nextTuesday);
  await lane.waitFor();
  assert.equal(await button(page, 'Horizontal').getAttribute('aria-pressed'), 'true');
  const week = await page.locator('#week').textContent();
  const { x, y, width, height } = await lane.boundingBox();
  const move = minute => page.mouse.move(x + width * minute / 1440, y + height / 2);
  await move(663);
  await page.mouse.down();
  await move(723);
  await page.mouse.up();
  await dialog(page, 'Confirm booking').waitFor();
  assert.equal(await page.locator('#start').inputValue(), '660');
  assert.equal(await page.locator('#end').inputValue(), '720');
  await page.getByLabel('Name on the calendar').fill('Layout test');
  await button(page, 'Book hood').click();
  const owned = button(page, /Layout test.*Your booking/);
  await owned.waitFor();
  const id = await owned.getAttribute('data-booking-id');
  for (const view of ['Vertical', 'Horizontal']) {
    await button(page, view).click();
    assert.equal(await page.locator('#week').textContent(), week);
    assert.equal(await owned.getAttribute('data-booking-id'), id);
  }
});
