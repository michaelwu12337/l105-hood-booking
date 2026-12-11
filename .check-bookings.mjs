import { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';

class BlobPreconditionFailedError extends Error {}
class BlobNotFoundError extends Error {}
const files = new Map();
const schedulePath = 'bookings/schedule.json';
let failNextWrite = false;
let loseNextWriteResponse = false;
let listCalls = 0;
const seed = (path, entries) => files.set(path, { data: JSON.stringify(entries), etag: '"' + randomUUID() + '"' });

mock.module('@vercel/blob', { exports: {
  BlobNotFoundError,
  BlobPreconditionFailedError,
  async head() { throw Error('Unexpected metadata request for a strong ETag'); },
  async get(path, options) {
    assert.equal(options.useCache, false);
    assert.equal(options.access, 'private');
    const item = files.get(path);
    await tick();
    return item && { stream: new Response(item.data).body, blob: { etag: item.etag } };
  },
  async list({ prefix, cursor }) {
    listCalls++;
    const paths = [...files.keys()].filter(path => path.startsWith(prefix)).sort();
    const index = Number(cursor || 0);
    return {
      blobs: paths.slice(index, index + 1).map(pathname => ({ pathname })),
      hasMore: index + 1 < paths.length,
      cursor: String(index + 1)
    };
  },
  async put(path, data, options) {
    assert.equal(path, schedulePath);
    assert.equal(options.access, 'private');
    await tick();
    if (failNextWrite) {
      failNextWrite = false;
      throw Error('Simulated Blob write failure');
    }
    const current = files.get(path);
    if (current && (!options.allowOverwrite || current.etag !== options.ifMatch)) {
      throw new BlobPreconditionFailedError();
    }
    seed(path, JSON.parse(data));
    if (loseNextWriteResponse) {
      loseNextWriteResponse = false;
      throw new BlobPreconditionFailedError();
    }
  }
} });

const { default: api } = await import('./api/bookings.js');
const futureMonday = new Date(Date.now() + 14 * 86400000);
futureMonday.setUTCDate(futureMonday.getUTCDate() - (futureMonday.getUTCDay() + 6) % 7);
const week = offset => new Date(+futureMonday + offset * 7 * 86400000).toISOString().slice(0, 10);
const day = week(0);
const nextWeek = week(1);
const unrelatedWeek = week(2);
const origin = 'https://l105-hood-booking.vercel.app';
const send = (method, cookie, body, start = day, requestOrigin = origin) => api.fetch(new Request(origin + '/api/bookings?start=' + start, {
  method,
  headers: {
    origin: requestOrigin,
    ...(cookie ? { cookie } : {}),
    ...(body ? { 'Content-Type': 'application/json' } : {})
  },
  ...(body ? { body: JSON.stringify(body) } : {})
}));
const session = async () => (await send('GET')).headers.get('set-cookie').split(';')[0];
const readWeek = async (cookie, start) => (await send('GET', cookie, null, start)).json();
const bookings = async (cookie, start) => (await readWeek(cookie, start)).bookings;
const viewWeek = async (cookie, start = day) => send('POST', cookie, { action: 'view-week', start });
const [a, b] = await Promise.all([session(), session()]);
const owner = createHash('sha256').update(a.split('=')[1]).digest('hex');
const legacy = { id: randomUUID(), owner, day, start_min: 510, end_min: 540, name: 'QA' };
const unrelated = { ...legacy, id: randomUUID(), day: unrelatedWeek, name: 'RESERVED' };
const legacyPath = date => 'bookings/weeks/' + date + '.json';
seed(legacyPath(day), [legacy]);
seed(legacyPath(unrelatedWeek), [unrelated]);
const visibleLegacy = { id: legacy.id, day, start_min: 510, end_min: 540, name: 'QA', mine: true };
assert.deepEqual(await bookings(a), [visibleLegacy]);
assert.equal(files.has(schedulePath), false);

const slot = { name: '  Máire O’Connor  ', day, start: 705, end: 720 };
const attempts = await Promise.all([
  send('POST', a, { ...slot, view: day }), send('POST', b, { ...slot, view: day })
]);
assert.deepEqual(attempts.map(response => response.status).sort(), [201, 409]);
const conflict = await attempts.find(response => response.status === 409).json();
assert.equal(conflict.code, 'overlap');
assert.equal(conflict.schedule.bookings.find(booking => booking.start_min === slot.start).name, 'Máire O’Connor');
assert.equal(conflict.clicks.count, 1);
assert.equal((await readWeek(a)).clicks.count, 1);
assert.deepEqual((await readWeek(b)).history, []);
const winner = attempts[0].status === 201 ? a : b;
const other = winner === a ? b : a;
const id = (await attempts.find(response => response.status === 201).json()).id;
assert.deepEqual((await bookings(other)).find(booking => booking.id === id),
  { id, day, start_min: 705, end_min: 720, name: 'Máire O’Connor', mine: false });
assert.ok(listCalls >= 2);
assert.deepEqual(await bookings(a, unrelatedWeek),
  [{ id: unrelated.id, day: unrelatedWeek, start_min: 510, end_min: 540, name: 'RESERVED', mine: true }]);
const beforeRejected = files.get(schedulePath);
assert.equal((await send('POST', a, { ...slot, name: '123' })).status, 400);
assert.equal(files.get(schedulePath), beforeRejected);

const previous = { day, start: 705, end: 720 };
const move = { id, previous, day: nextWeek, start: 810, end: 840 };
assert.equal((await send('POST', null, slot)).status, 401);
assert.equal((await send('DELETE', other, { id, day }, day, 'https://other-site.test')).status, 403);
assert.equal((await send('PATCH', other, move, day, 'https://other-site.test')).status, 403);

failNextWrite = true;
const consoleError = mock.method(console, 'error', () => {});
assert.equal((await send('PATCH', winner, move)).status, 503);
consoleError.mock.restore();
assert.equal((await bookings(winner)).find(booking => booking.id === id).start_min, 705);
assert.deepEqual(await bookings(winner, nextWeek), []);

const contest = await Promise.all([
  send('PATCH', null, move),
  send('POST', other, { ...move, name: '李小明' })
]);
assert.deepEqual(contest.map(response => response.status), contest[0].status === 200 ? [200, 409] : [409, 201]);
if (contest[0].status === 409) {
  const blocker = (await contest[1].json()).id;
  assert.ok((await bookings(winner)).some(booking => booking.id === id));
  assert.equal((await send('DELETE', null, { id: blocker, day: nextWeek })).status, 200);
  assert.equal((await send('PATCH', other, move)).status, 200);
}
assert.equal((await bookings(winner)).some(booking => booking.id === id), false);
assert.deepEqual(await bookings(winner, nextWeek),
  [{ id, day: nextWeek, start_min: 810, end_min: 840, name: 'Máire O’Connor', mine: true }]);
const originalHistory = (await readWeek(a)).history;
const movedHistory = (await readWeek(b, nextWeek)).history;
assert.equal(originalHistory.length, 1);
assert.ok(movedHistory.some(event => JSON.stringify(event) === JSON.stringify(originalHistory[0])));
assert.deepEqual({ ...originalHistory[0], changedAt: undefined }, {
  type: 'rescheduled', changedAt: undefined,
  before: { day, start_min: 705, end_min: 720, name: 'Máire O’Connor' },
  after: { day: nextWeek, start_min: 810, end_min: 840, name: 'Máire O’Connor' }
});
assert.deepEqual((await readWeek(b, unrelatedWeek)).history, []);
const stale = await send('PATCH', winner, { ...move, view: nextWeek });
assert.equal(stale.status, 409);
const staleResult = await stale.json();
assert.equal(staleResult.code, 'stale-booking');
assert.deepEqual(staleResult.schedule.bookings, await bookings(winner, day));
assert.deepEqual(staleResult.schedule.history, originalHistory);
assert.equal((await send('DELETE', winner, { id, ...previous })).status, 409);

const movedSlot = { day: nextWeek, start: 810, end: 840 };
assert.equal((await send('PATCH', winner, { ...move, previous: movedSlot, start: 825, end: 855 })).status, 200);
assert.equal((await send('DELETE', winner, { id, ...movedSlot })).status, 409);
assert.equal((await send('DELETE', null, { id, day: nextWeek, start: 825, end: 855 })).status, 200);
assert.deepEqual(await bookings(other, nextWeek), []);
const rebooked = await send('POST', other, { name: 'Another member', day: nextWeek, start: 825, end: 855 });
assert.equal(rebooked.status, 201);
assert.equal((await send('DELETE', other, { id: (await rebooked.json()).id, day: nextWeek })).status, 200);
assert.deepEqual(await bookings(a), [visibleLegacy]);
const oldName = { day, start: 510, end: 540, name: 'QA' };
const rename = { id: legacy.id, day, start: 510, end: 540, name: '  Quality Check  ', previous: oldName };
assert.equal((await send('PATCH', a, { ...rename, name: '123' })).status, 400);
const beforeRenameHistory = (await readWeek(b)).history;
const renamed = await send('PATCH', b, rename);
assert.equal(renamed.status, 200);
const { clicks: renameClicks, ...renameResult } = await renamed.json();
assert.deepEqual(renameResult, { id: legacy.id, name: 'Quality Check' });
assert.ok(renameClicks.count > 2);
assert.deepEqual((await readWeek(b)).history, beforeRenameHistory);
assert.deepEqual(await bookings(a), [{ ...visibleLegacy, name: 'Quality Check' }]);
assert.deepEqual(await bookings(b), [{ ...visibleLegacy, name: 'Quality Check', mine: false }]);
assert.equal((await send('PATCH', a, { ...rename, name: 'Stale edit' })).status, 409);
assert.equal((await send('DELETE', a, { id: legacy.id, day })).status, 200);
assert.deepEqual(await bookings(a), []);
assert.deepEqual(JSON.parse(files.get(legacyPath(day)).data), [legacy]);
const cancelledHistory = (await readWeek(b)).history;
assert.equal(cancelledHistory.length, beforeRenameHistory.length + 1);
assert.equal(cancelledHistory[0].type, 'cancelled');
assert.deepEqual(cancelledHistory[0].before, { day, start_min: 510, end_min: 540, name: 'Quality Check' });
assert.ok(!Number.isNaN(Date.parse(cancelledHistory[0].changedAt)));

let now = Date.parse('2025-05-11T15:59:59Z');
const clock = mock.method(Date, 'now', () => now);
const previousActivity = JSON.parse(files.get(schedulePath).data);
previousActivity.find(row => row.kind === 'weekly-activity').clicks = { '2025-05-05': 123 };
seed(schedulePath, previousActivity);
const beforeReads = files.get(schedulePath);
const opened = await viewWeek(null, nextWeek);
assert.equal(opened.status, 200);
assert.ok(opened.headers.get('set-cookie')?.startsWith('__Host-l105='));
assert.deepEqual((await opened.json()).clicks, { week: '2025-05-05', count: 0, refreshes: 0 });
assert.deepEqual((await readWeek(b, unrelatedWeek)).clicks, { week: '2025-05-05', count: 0, refreshes: 0 });
assert.equal(files.get(schedulePath), beforeReads);

const refreshWeek = (cookie, start = day) => send('POST', cookie, { action: 'refresh-week', start });
assert.equal((await refreshWeek(a, 'invalid')).status, 400);
assert.equal(files.get(schedulePath), beforeReads);
const refreshed = await refreshWeek(null, nextWeek);
assert.equal(refreshed.status, 200);
assert.ok(refreshed.headers.get('set-cookie')?.startsWith('__Host-l105='));
assert.deepEqual((await refreshed.json()).clicks, { week: '2025-05-05', count: 0, refreshes: 1 });
loseNextWriteResponse = true;
const refreshResults = await Promise.all([refreshWeek(a), refreshWeek(b)]);
const recordedRefreshes = await Promise.all(refreshResults.map(async response => (await response.json()).clicks.refreshes));
assert.deepEqual(recordedRefreshes.sort(), [2, 3]);
assert.deepEqual((await readWeek(b, unrelatedWeek)).clicks, { week: '2025-05-05', count: 0, refreshes: 3 });
const beforeFailedRefresh = files.get(schedulePath);
failNextWrite = true;
const quiet = mock.method(console, 'error', () => {});
const failedRefresh = await refreshWeek(a);
quiet.mock.restore();
assert.equal(failedRefresh.status, 200);
const unconfirmed = await failedRefresh.json();
assert.equal(unconfirmed.refreshUnconfirmed, true);
assert.equal(unconfirmed.clicks.refreshes, 3);
assert.equal(files.get(schedulePath), beforeFailedRefresh);


loseNextWriteResponse = true;
const testSlot = { day: unrelatedWeek, start: 900, end: 960, name: 'Counter Test' };
const created = await send('POST', a, testSlot);
assert.equal(created.status, 201);
const { id: counterId, clicks: createCount } = await created.json();
assert.deepEqual(createCount, { week: '2025-05-05', count: 1, refreshes: 3 });
const afterCreate = files.get(schedulePath);
const unchanged = await send('PATCH', b, { id: counterId, ...testSlot, previous: testSlot });
assert.equal(unchanged.status, 200);
const noChange = await unchanged.json();
assert.equal(noChange.unchanged, true);
assert.equal(noChange.clicks.count, 1);
assert.equal(files.get(schedulePath), afterCreate);

const movedTest = { ...testSlot, start: 915 };
const movedTestResult = await send('PATCH', b, { id: counterId, ...movedTest, previous: testSlot });
assert.equal(movedTestResult.status, 200);
assert.equal((await movedTestResult.json()).clicks.count, 2);
const renamedTest = await send('PATCH', a, { id: counterId, ...movedTest, name: 'New Name', previous: movedTest });
assert.equal(renamedTest.status, 200);
assert.equal((await renamedTest.json()).clicks.count, 3);
const cancelledTest = await send('DELETE', a, { id: counterId, day: unrelatedWeek });
assert.equal(cancelledTest.status, 200);
assert.equal((await cancelledTest.json()).clicks.count, 4);
assert.equal(JSON.parse(files.get(schedulePath).data).find(row => row.kind === 'weekly-activity').clicks['2025-05-05'], 123);

now += 1000;
assert.deepEqual((await readWeek(b)).clicks, { week: '2025-05-12', count: 0, refreshes: 0 });
const nextWeekWrite = await send('POST', a, testSlot);
assert.equal(nextWeekWrite.status, 201);
assert.deepEqual((await nextWeekWrite.json()).clicks, { week: '2025-05-12', count: 1, refreshes: 0 });
assert.deepEqual((await readWeek(b)).history, cancelledHistory);
clock.mock.restore();
console.log('Passed booking, history, saved changes and refreshes, retries, and Hong Kong week rollover checks.');

const pastBooking = { id: randomUUID(), owner, day, start_min: 510, end_min: 540, name: 'Completed' };
const running = { ...pastBooking, id: randomUUID(), start_min: 555, end_min: 615, name: 'Current' };
const futureBooking = { ...pastBooking, id: randomUUID(), start_min: 630, end_min: 660, name: 'Upcoming' };
seed(schedulePath, [pastBooking, running, futureBooking]);
const localTime = (hour, minute) => Date.parse(day + 'T00:00:00+08:00') + (hour * 60 + minute) * 60000;
let checkTime = localTime(9, 14);
const checkoutClock = mock.method(Date, 'now', () => checkTime);
const changeDetails = booking => {
  const { id, day, start_min: start, end_min: end, name } = booking;
  return { id, day, start, end, previous: { day, start, end, name }, view: day };
};
const checkout = details => send('PATCH', b, { ...details, action: 'check-out' });
const original = files.get(schedulePath);
assert.equal((await checkout(changeDetails(running))).status, 409);
checkTime = localTime(9, 15);
for (const booking of [pastBooking, running]) {
  const details = changeDetails(booking);
  assert.equal((await send('DELETE', a, details)).status, 409);
  assert.equal((await send('PATCH', a, { ...details, name: 'Renamed' })).status, 409);
  assert.equal((await send('PATCH', a, { ...details, day: nextWeek })).status, 409);
}
assert.equal((await checkout(changeDetails(pastBooking))).status, 409);
assert.equal(files.get(schedulePath), original);

checkTime = localTime(9, 34) + 1000;
const checkedOut = await checkout(changeDetails(running));
assert.equal(checkedOut.status, 200);
const afterCheckout = await checkedOut.json();
assert.equal(afterCheckout.clicks.count, 1);
assert.deepEqual(afterCheckout.schedule.history.map(event => event.type), ['checked-out']);
const shortened = afterCheckout.schedule.bookings.find(booking => booking.id === running.id);
assert.equal(shortened.checkedOutAt, new Date(checkTime).toISOString());
assert.equal(shortened.end_min, 575);
assert.equal((await checkout(changeDetails(shortened))).status, 409);
assert.equal((await send('POST', a, { day, start: 570, end: 585, name: 'Overlaps' })).status, 400);
assert.equal((await send('POST', a, { day, start: 585, end: 615, name: 'Replacement' })).status, 201);
assert.equal((await readWeek(b)).clicks.count, 2);
checkoutClock.mock.restore();
console.log('Passed started-booking locks, early checkout, and reuse of released time.');

files.delete(schedulePath);
const overnight = { ...legacy, start_min: 1380, end_min: 1440 };
const otherBooking = { ...legacy, id: randomUUID(), start_min: 1320, end_min: 1380,
  owner: createHash('sha256').update(b.split('=')[1]).digest('hex') };
const secondName = 'Chloe, ' + '陳'.repeat(30);
const sameBrowser = { ...legacy, id: randomUUID(), name: secondName, start_min: 1260, end_min: 1320 };
seed(legacyPath(day), [overnight, otherBooking, sameBrowser]);
const subscribe = (cookie, name = legacy.name, requestOrigin = origin) =>
  send('POST', cookie, { action: 'calendar-subscription', name }, day, requestOrigin);
const getNames = cookie => api.fetch(new Request(origin + '/api/bookings?subscription=names', {
  headers: cookie ? { cookie } : {}
}));
assert.equal((await getNames(null)).status, 401);
assert.deepEqual((await (await getNames(a)).json()).names, [secondName, legacy.name, unrelated.name]);
assert.deepEqual((await (await getNames(b)).json()).names, [legacy.name]);
assert.equal((await subscribe(null)).status, 401);
assert.equal((await subscribe(await session())).status, 409);
assert.equal((await subscribe(b, secondName)).status, 409);
assert.equal((await subscribe(a, legacy.name, 'https://example.com')).status, 403);
assert.equal((await send('POST', a, { action: 'calendar-subscription' })).status, 400);
assert.equal(files.has(schedulePath), false);
const [firstLink, secondLink, otherLink, sameBrowserLink] = await Promise.all([
  subscribe(a), subscribe(a), subscribe(b), subscribe(a, secondName)
]);
assert.deepEqual([firstLink.status, secondLink.status, otherLink.status, sameBrowserLink.status], [200, 200, 200, 200]);
const { calendarPath } = await firstLink.json();
const otherPath = (await otherLink.json()).calendarPath;
const sameBrowserPath = (await sameBrowserLink.json()).calendarPath;
assert.equal((await secondLink.json()).calendarPath, calendarPath);
assert.equal(new Set([calendarPath, otherPath, sameBrowserPath]).size, 3);
assert.equal(calendarPath.includes(a.split('=')[1]), false);
assert.equal((await readWeek(a)).clicks.count, 0);
const currentRows = JSON.parse(files.get(schedulePath).data);
assert.equal(currentRows.filter(row => row.kind === 'calendar-subscription').length, 3);
const oldKey = randomUUID().replaceAll('-', '').repeat(2);
const oldKeyHash = createHash('sha256').update(oldKey).digest('hex');
seed(schedulePath, [...currentRows, { kind: 'calendar-subscription', keyHash: oldKeyHash, bookingOwner: owner }]);
const feed = (path = calendarPath, options) => api.fetch(new Request(origin + path, options));
assert.equal((await feed('/api/bookings?calendar=' + a.split('=')[1])).status, 404);
assert.equal((await feed('/api/bookings?calendar=invalid')).status, 404);
assert.equal((await feed('/api/bookings?calendar=' + oldKey)).status, 410);
assert.equal((await feed(calendarPath, { method: 'DELETE' })).status, 405);
const feedResponse = await feed();
const originalEtag = feedResponse.headers.get('etag');
assert.match(feedResponse.headers.get('content-type'), /^text\/calendar/);
assert.equal(feedResponse.headers.has('set-cookie'), false);
assert.equal(await (await feed(calendarPath, { method: 'HEAD' })).text(), '');
const originalFeed = await feedResponse.text();
const event = originalFeed.match(/BEGIN:VEVENT\r\nUID:([^\r]+)\r\n[\s\S]*?END:VEVENT\r\n/)[0];
const eventId = event.match(/UID:([^\r]+)/)[1];
const date = value => value.replaceAll('-', '');
assert.ok(event.includes('DTSTART:' + date(day) + 'T150000Z\r\nDTEND:' + date(day) + 'T160000Z'));
assert.doesNotMatch(originalFeed, /T130000Z/);
assert.ok(!originalFeed.includes('T140000Z'));
const sameBrowserFeed = await (await feed(sameBrowserPath)).text();
assert.match(sameBrowserFeed, /T130000Z/);
assert.doesNotMatch(sameBrowserFeed, /T150000Z/);
assert.ok(sameBrowserFeed.split('\r\n').every(line => Buffer.byteLength(line) <= 75));
assert.ok(sameBrowserFeed.replace(/\r\n /g, '').includes('X-WR-CALNAME:L105 Hood – ' + secondName.replace(',', '\\,')));
const otherFeed = await (await feed(otherPath)).text();
assert.match(otherFeed, /T140000Z/);
assert.doesNotMatch(otherFeed, /T130000Z|DTSTART:.*T150000Z/);
assert.equal((await feed(calendarPath, { headers: { 'If-None-Match': originalEtag } })).status, 304);
assert.equal((await send('PATCH', b, { ...changeDetails(overnight), day: nextWeek })).status, 200);
const movedResponse = await feed(calendarPath, { headers: { 'If-None-Match': originalEtag } });
assert.equal(movedResponse.status, 200);
const movedFeed = await movedResponse.text();
assert.ok(movedFeed.includes('UID:' + eventId + '\r\n'));
assert.ok(movedFeed.includes('SEQUENCE:1\r\nDTSTART:' + date(nextWeek) + 'T150000Z'));
assert.ok(!movedFeed.includes('DTSTART:' + date(day) + 'T150000Z'));
assert.equal((await send('DELETE', b, { id: overnight.id, day: nextWeek })).status, 200);
assert.ok(!(await (await feed()).text()).includes('UID:' + eventId));
assert.equal(await (await feed(sameBrowserPath)).text(), sameBrowserFeed);
assert.equal(await (await feed(otherPath)).text(), otherFeed);
assert.equal((await readWeek(a)).clicks.count, 2);
console.log('Passed calendar subscriptions by name and browser, legacy link retirement, Hong Kong times, and reschedule/cancel checks.');
