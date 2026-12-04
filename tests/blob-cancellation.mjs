import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
// Intercept the real SDK's HTTP transport, including the version bundled with it.
const { MockAgent, getGlobalDispatcher, setGlobalDispatcher } =
  createRequire(require.resolve('@vercel/blob'))('undici');

const store = 'l105teststore';
const managementOrigin = 'https://blob.test.invalid';
const downloadOrigin = 'https://' + store + '.private.blob.vercel-storage.com';
const pathname = 'bookings/schedule.json';
const token = randomBytes(32).toString('hex');
const owner = createHash('sha256').update(token).digest('hex');
const day = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
const origin = 'https://booking.test.invalid';
const target = { id: 'cancel-me', owner, day, name: 'QA', start_min: 480, end_min: 495 };
const otherEntries = Array.from({ length: 9 }, (_, i) => ({
  ...target, id: 'keep-' + i, owner: 'different-account', name: 'Another lab member ' + i,
  start_min: 495 + i * 15, end_min: 510 + i * 15
}));
process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_' + store + '_testonly';
process.env.VERCEL_BLOB_API_URL = managementOrigin;
const { default: api } = await import('../api/bookings.js');

async function verify(t, { weakEvenWithIdentity = false, race = false } = {}) {
  const mock = new MockAgent();
  const dispatcher = getGlobalDispatcher();
  mock.disableNetConnect();
  setGlobalDispatcher(mock);
  t.after(async () => { setGlobalDispatcher(dispatcher); await mock.close(); });

  let revision = 1;
  let entries = [target, ...otherEntries];
  let wireReads = 0;
  let headReads = 0;
  let writes = 0;
  const etag = () => '"revision-' + revision + '"';
  mock.get(downloadOrigin).intercept({ path: '/' + pathname + '?cache=0', method: 'GET' })
    .reply(({ headers }) => {
      wireReads++;
      const weak = headers['accept-encoding'] !== 'identity' || weakEvenWithIdentity;
      const data = JSON.stringify(entries);
      return {
        statusCode: 200,
        data: weak ? gzipSync(data) : data,
        responseOptions: { headers: {
          'content-type': 'application/json',
          etag: (weak ? 'W/' : '') + etag(),
          ...(weak ? { 'content-encoding': 'gzip' } : {})
        } }
      };
    }).persist();
  mock.get(managementOrigin).intercept({ path: '/?url=' + encodeURIComponent(pathname), method: 'GET' })
    .reply(() => {
      headReads++;
      if (race && headReads === 1) {
        entries = [...entries, { ...target, id: 'concurrent-change', start_min: 720, end_min: 735 }];
        revision++;
      }
      return { statusCode: 200, data: { etag: etag(), uploadedAt: new Date().toISOString() } };
    }).persist();
  mock.get(managementOrigin).intercept({ path: '/?pathname=' + encodeURIComponent(pathname), method: 'PUT' })
    .reply(({ headers, body }) => {
      if (headers['x-if-match'] !== etag()) {
        return { statusCode: 412, data: { error: { code: 'precondition_failed' } } };
      }
      assert.equal(headers['x-allow-overwrite'], '1');
      writes++;
      entries = JSON.parse(body);
      revision++;
      return { statusCode: 200, data: { etag: etag() } };
    }).persist();

  const response = await api.fetch(new Request(origin + '/api/bookings', {
    method: 'DELETE',
    headers: { origin, cookie: '__Host-l105=' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ id: target.id, day, start: target.start_min, end: target.end_min })
  }));
  assert.equal(response.status, 200, await response.text());
  assert.equal(writes, 1);
  const bookings = entries.filter(row => row.kind !== 'weekly-activity');
  assert.deepEqual(bookings.slice(0, otherEntries.length), otherEntries);
  assert.equal(bookings.length, otherEntries.length + Number(race));
  if (race) assert.equal(bookings.at(-1).id, 'concurrent-change');
  const activity = entries.find(row => row.kind === 'weekly-activity');
  const [{ type, before }] = activity.history;
  assert.equal(activity.history.length, 1);
  assert.equal(type, 'cancelled');
  assert.deepEqual(before, { day, start_min: target.start_min, end_min: target.end_min, name: target.name });
  assert.deepEqual(Object.values(activity.bookingChanges), [1]);
  assert.equal(wireReads, race ? 2 : 1);
  assert.equal(headReads, race ? 2 : Number(weakEvenWithIdentity));
}

test('cancels an owned booking when the Blob delivery endpoint would compress the schedule', t => verify(t));
test('uses the matching storage ETag if Blob delivery still sends a weak validator', t =>
  verify(t, { weakEvenWithIdentity: true }));
test('rereads the schedule if the object changed before the matching storage ETag was available', t =>
  verify(t, { weakEvenWithIdentity: true, race: true }));
