import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { _android, request } from 'playwright';

const origin = 'https://l105-hood-booking.vercel.app';
_android.setDefaultTimeout(30000);
const phone = (await _android.devices())[0];
console.log('Connected to Android via adb');
assert(phone, 'Android emulator is required');
const profile = 'Android Chrome';
const device = true;
const proxy = process.env.BOOKING_TEST_PROXY;
const owner = await phone.launchBrowser({
  pkg: 'com.android.chrome', hasTouch: true, isMobile: true,
  args: ['--no-first-run','--disable-fre', ...(proxy ? ['--proxy-server=' + proxy.replace('127.0.0.1','10.0.2.2')] : ['--no-proxy-server'])]
});
console.log('Connected to Android Chrome');
const page = await owner.newPage();
page.setDefaultTimeout(25000);
const observer = await request.newContext(proxy ? { proxy: { server: proxy } } : {});
const name = 'Release check ' + randomUUID().slice(0, 12);
const dayAt = days => new Date(Date.now() + 8 * 3600000 + days * 86400000).toISOString().slice(0, 10);
const day = dayAt(35 + 8 * 7 + (process.platform === 'win32' ? 2 : 0));
const nextDay = dayAt(42 + 8 * 7 + (process.platform === 'win32' ? 2 : 0));
const read = async (tab,date) => {
  if (tab === observer) {
    const result = await observer.get(origin + '/api/bookings?start=' + date);
    assert(result.ok());
    return (await result.json()).bookings;
  }
  return tab.evaluate(async d => {
  const response = await fetch('/api/bookings?start=' + d, { cache: 'no-store' });
  if (!response.ok) throw Error('Calendar read failed, HTTP ' + response.status);
  return (await response.json()).bookings;
}, date);
};
const btn = (tab, selector) => device && tab === page ? tab.locator(selector).tap() : tab.locator(selector).click();
const find = async (tab, date) => (await read(tab, date)).find(b => b.name === name);
const owned = page.locator('button[data-booking-id].mine').filter({ hasText: name });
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
    const start = (90 + 8 * 120 + i * 15) % 1440;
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
try {
  if (proxy) {
    await page.goto('https://www.cloudflare.com/cdn-cgi/trace');
    const actual = (await page.locator('body').innerText()).match(/^ip=(.+)$/m)?.[1].trim();
    const expected = (await (await observer.get('https://www.cloudflare.com/cdn-cgi/trace')).text()).match(/^ip=(.+)$/m)?.[1].trim();
    assert(actual && actual === expected, 'Android Chrome did not take the VPN route');
  }
  const entry = await page.goto(origin + '/timeline');
  assert.equal(entry.status(), 200);
  console.log(profile, 'model', phone.model(), 'entry', entry.headers()['x-vercel-id']?.split('::')[0]);
  const chromeVersion = await page.evaluate(() => navigator.userAgent);
  console.log('Device user agent', chromeVersion);
  await page.locator('#days[aria-busy="false"] .timeline-grid').waitFor();
  const first = await slot(day);
  const second = await slot(nextDay);
  // Navigate to a future week even if the current week has just ended.
  const firstDay = await page.locator('.timeline-track').first().getAttribute('data-day');
  const nextMonday = new Date(Date.parse(firstDay) + 7 * 86400000).toISOString().slice(0,10);
  await btn(page, '#next');
  await page.locator('.timeline-track[data-day="' + nextMonday + '"]').waitFor({state:'attached'});
  await btn(page, '#new');
  const modal = page.locator('#booking-dialog[open]');
  try { await modal.waitFor({timeout:5000}); }
  catch {
    console.log('Retrying New after its calendar week was ready');
    await btn(page,'#new'); await modal.waitFor();
  }
  if (await page.locator('#saved-name').isVisible()) await page.locator('#saved-name').selectOption('');
  await page.locator('#custom-name').fill(name);
  await setFields(first);
  await submit('POST');
  await owned.waitFor();
  await shared(day, first);
  console.log('Created and visible to a separate browser session');
  await (device ? owned.tap() : owned.click());
  await btn(page, '#edit');
  await setFields(second);
  await submit('PATCH');
  await owned.waitFor();
  await shared(nextDay, second, day);
  console.log('Moved across weeks; original slot released');
  await page.reload();
  await btn(page, '#next');
  // Reopen the target week through normal navigation after a fresh visit.
  const targetMonday = new Date(nextDay);
  targetMonday.setUTCDate(targetMonday.getUTCDate() - (targetMonday.getUTCDay() + 6) % 7);
  for (let weeks = 0; ; weeks++) {
    assert(weeks < 20, 'Target week did not load');
    await page.locator('#days[aria-busy="false"] .timeline-grid').waitFor();
    const firstDisplayed = await page.locator('.timeline-track').first().getAttribute('data-day');
    if (firstDisplayed === targetMonday.toISOString().slice(0, 10)) break;
    assert(firstDisplayed < nextDay, 'Unexpected week after reload');
    await btn(page, '#next');
  }
  if (device) await btn(page, '#day-picker [data-day="' + nextDay + '"]');
  await (device ? owned.tap() : owned.click());
  await btn(page, '#cancel');
  await submit('DELETE');
  await owned.waitFor({ state: 'detached' });
  await shared(nextDay, null, day);
  console.log('Cancelled after reload; both weeks clear for a separate browser session');
} finally {
  try {
    for (const date of [day, nextDay]) {
      const booking = await find(page, date);
      if (!booking) continue;
      assert(booking.mine && booking.name === name);
      const http = await page.evaluate(async b => (await fetch('/api/bookings', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: b.id, day: b.day, start: b.start_min, end: b.end_min })
      })).status, booking);
      assert.equal(http, 200, 'Test booking cleanup failed');
      await shared(date, null);
    }
  } finally { await observer.dispose(); await owner.close(); await phone.close(); }
}
