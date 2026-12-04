import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chromium, firefox, webkit, devices } from 'playwright';

const origin = 'https://l105-hood-booking.vercel.app';
const profile = process.argv[2];
const profiles = {
  chrome: [chromium, { channel: 'chrome' }],
  edge: [chromium, { channel: 'msedge' }],
  firefox: [firefox, {}],
  webkit: [webkit, {}],
  iphone: [webkit, {}, 'iPhone 15'],
  android: [chromium, { channel: 'chrome' }, 'Pixel 7']
};
assert(Object.hasOwn(profiles, profile), 'Choose a supported browser profile');
const [engine, launch, device] = profiles[profile];
const proxy = process.env.BOOKING_TEST_PROXY;
const browser = await engine.launch({ ...launch, ...(proxy ? { proxy: { server: proxy } } : {}) });
const owner = await browser.newContext(device ? devices[device] : {});
const other = await browser.newContext();
let page = await owner.newPage();
const creator = page;
page.setDefaultTimeout(18000);
const observer = await other.newPage();
const name = 'Release check ' + randomUUID().slice(0, 12);
const dayAt = days => new Date(Date.now() + 8 * 3600000 + days * 86400000).toISOString().slice(0, 10);
const day = dayAt(35 + Object.keys(profiles).indexOf(profile) * 7 + (process.platform === 'win32' ? 2 : 0));
const nextDay = dayAt(42 + Object.keys(profiles).indexOf(profile) * 7 + (process.platform === 'win32' ? 2 : 0));
const read = (tab, date) => tab.evaluate(async d => {
  const response = await fetch('/api/bookings?start=' + d, { cache: 'no-store' });
  if (!response.ok) throw Error('Calendar read failed, HTTP ' + response.status);
  return (await response.json()).bookings;
}, date);
const btn = (tab, selector) => device && tab === page ? tab.locator(selector).tap() : tab.locator(selector).click();
const find = async (tab, date) => (await read(tab, date)).find(b => b.name === name);
const bookingButton = () => page.locator('button[data-booking-id]').filter({hasText:name});
async function shared(date, expected, previous) {
  for (let i = 0; i < 8; i++) {
    const found = await find(observer, date);
    if (expected ? found && !found.mine && found.start_min === expected.start && found.end_min === expected.end : !found) {
      if (!previous || !(await find(observer, previous))) return;
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw Error('Shared calendar contents did not match the confirmed change');
}
async function slot(date) {
  const entries = await read(observer, date);
  for (let i = 0; i < 96; i++) {
    const start = (90 + Object.keys(profiles).indexOf(profile) * 120 + i * 15) % 1440;
    if (!entries.some(b => b.day === date && b.start_min < start + 15 && b.end_min > start)) {
      return { day: date, start, end: start + 15 };
    }
  }
  throw Error('No available test slot');
}
async function setFields(value) {
  await page.locator('#date').fill(value.day);
  await page.locator('#start').selectOption(String(value.start));
  await page.locator('#end').selectOption(String(value.end));
}
async function submit(method) {
  const result = page.waitForResponse(r => new URL(r.url()).pathname === '/api/bookings' && r.request().method() === method);
  await btn(page, '#submit');
  const response = await result;
  if (!response.ok()) throw Error(method + ' returned HTTP ' + response.status() + ': ' + (await response.json()).message);
  await page.locator('#booking-dialog').waitFor({ state: 'hidden' });
  await page.locator('#days[aria-busy="false"]').waitFor();
}
async function visitDate(date) {
  await page.goto(origin + '/timeline');
  const target = new Date(date);
  target.setUTCDate(target.getUTCDate() - (target.getUTCDay() + 6) % 7);
  const targetWeek = target.toISOString().slice(0,10);
  for (let weeks = 0; weeks < 20; weeks++) {
    await page.locator('#days[aria-busy="false"] .timeline-grid').waitFor();
    const displayed = await page.locator('.timeline-track').first().getAttribute('data-day');
    if (displayed === targetWeek) {
      if (device) await btn(page, '#day-picker [data-day="' + date + '"]');
      return;
    }
    assert(displayed < targetWeek, 'Skipped the chosen week');
    await btn(page, '#next');
  }
  throw Error('Target week did not load');
}
try {
  const entry = await page.goto(origin + '/timeline');
  assert.equal(entry.status(), 200);
  assert.equal(page.url(), origin + '/timetable');
  const js = Buffer.from(await page.evaluate(async () => (await fetch('/booking.js', {cache:'no-store'})).text()));
  assert.equal(createHash('sha1').update('blob ' + js.length + '\0').update(js).digest('hex'), '156a422618500e89c84363c148a962f2c20488a8');
  console.log('Verified published shared-edit build 156a422618');
  console.log(profile, 'version', browser.version(), 'entry', entry.headers()['x-vercel-id']?.split('::')[0]);
  await observer.goto(origin + '/');
  await page.locator('#days[aria-busy="false"] .timeline-grid').waitFor();
  const first = await slot(day);
  const second = await slot(nextDay);
  // Navigate to a future week even if the current week has just ended.
  await btn(page, '#next');
  await btn(page, '#new');
  await page.locator('#custom-name').fill(name);
  await setFields(first);
  await submit('POST');
  await bookingButton().waitFor();
  await shared(day, first);
  console.log('Created and visible to a separate browser session');
  const guest = await browser.newContext(device ? devices[device] : {});
  page = await guest.newPage();
  page.setDefaultTimeout(18000);
  await visitDate(day);
  const visible = await find(page, day);
  assert(visible && !visible.mine, 'Editor must be a different browser profile');
  await (device ? bookingButton().tap() : bookingButton().click());
  await btn(page, '#edit');
  await setFields(second);
  await submit('PATCH');
  await bookingButton().waitFor();
  await shared(nextDay, second, day);
  console.log('Moved across weeks; original slot released');
  await visitDate(nextDay);
  await (device ? bookingButton().tap() : bookingButton().click());
  await btn(page, '#cancel');
  await submit('DELETE');
  await bookingButton().waitFor({ state: 'detached' });
  await shared(nextDay, null, day);
  console.log('Cancelled after reload; both weeks clear for a separate browser session');
} finally {
  try {
    for (const date of [day, nextDay]) {
      const booking = await find(creator, date);
      if (!booking) continue;
      assert(booking.mine && booking.name === name);
      const http = await creator.evaluate(async b => (await fetch('/api/bookings', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: b.id, day: b.day, start: b.start_min, end: b.end_min })
      })).status, booking);
      assert.equal(http, 200, 'Test booking cleanup failed');
      await shared(date, null);
    }
  } finally { await browser.close(); }
}
