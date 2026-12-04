import { mock } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { setImmediate as tick } from 'node:timers/promises';

class BlobPreconditionFailedError extends Error {}
class BlobNotFoundError extends Error {}
const files = new Map();
const schedulePath = 'bookings/schedule.json';
let failNextWrite = false;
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
const bookings = async (cookie, start) => (await (await send('GET', cookie, null, start)).json()).bookings;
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
const attempts = await Promise.all([send('POST', a, slot), send('POST', b, slot)]);
assert.deepEqual(attempts.map(response => response.status).sort(), [201, 409]);
const winner = attempts[0].status === 201 ? a : b;
const other = winner === a ? b : a;
const id = (await attempts.find(response => response.status === 201).json()).id;
assert.deepEqual((await bookings(other)).find(booking => booking.id === id),
  { id, day, start_min: 705, end_min: 720, name: 'Máire O’Connor', mine: false });
assert.ok(listCalls >= 2);
assert.deepEqual(await bookings(a, unrelatedWeek),
  [{ id: unrelated.id, day: unrelatedWeek, start_min: 510, end_min: 540, name: 'RESERVED', mine: true }]);
assert.equal((await send('POST', a, { ...slot, name: '123' })).status, 400);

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
assert.equal((await send('PATCH', winner, move)).status, 409);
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
const renamed = await send('PATCH', b, rename);
assert.equal(renamed.status, 200);
assert.deepEqual(await renamed.json(), { id: legacy.id, name: 'Quality Check' });
assert.deepEqual(await bookings(a), [{ ...visibleLegacy, name: 'Quality Check' }]);
assert.deepEqual(await bookings(b), [{ ...visibleLegacy, name: 'Quality Check', mine: false }]);
assert.equal((await send('PATCH', a, { ...rename, name: 'Stale edit' })).status, 409);
assert.equal((await send('DELETE', a, { id: legacy.id, day })).status, 200);
assert.deepEqual(await bookings(a), []);
assert.deepEqual(JSON.parse(files.get(legacyPath(day)).data), [legacy]);
console.log('Passed legacy migration, names, public editing, cancellation, and atomic moves with concurrent conflicts.');
