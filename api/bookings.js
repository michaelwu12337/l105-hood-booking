import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { BlobPreconditionFailedError, get, put } from '@vercel/blob';

const cookieName = '__Host-l105';
const validDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
const addDays = (day, count) => new Date(Date.parse(day) + count * 86400000).toISOString().slice(0, 10);
const monday = day => addDays(day, -((new Date(day).getUTCDay() + 6) % 7));
const key = day => 'bookings/weeks/' + monday(day) + '.json';
const ownerId = token => createHash('sha256').update(token).digest('hex');

class BookingError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(data, status = 200, cookie) {
  const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
  if (cookie) headers['Set-Cookie'] = cookieName + '=' + cookie + '; Secure; HttpOnly; Path=/; SameSite=Lax; Max-Age=31536000';
  return Response.json(data, { status, headers });
}

async function readWeek(path) {
  const result = await get(path, { access: 'private', useCache: false });
  if (!result) return { entries: [], etag: null };
  const entries = await new Response(result.stream).json();
  if (!Array.isArray(entries)) throw Error('Unexpected week format');
  return { entries, etag: result.blob.etag };
}

async function changeWeek(path, change) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const { entries, etag } = await readWeek(path);
    const next = change(entries);
    try {
      await put(path, JSON.stringify(next), {
        access: 'private', contentType: 'application/json', addRandomSuffix: false,
        ...(etag ? { allowOverwrite: true, ifMatch: etag } : { allowOverwrite: false })
      });
      return;
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError) continue;
      if (!etag && (await readWeek(path)).etag) continue;
      throw error;
    }
  }
  throw new BookingError(409, 'The schedule changed. Refresh and try again.');
}

async function handle(request) {
  const url = new URL(request.url);
  const token = (request.headers.get('cookie') || '').split(';').map(v=>v.trim())
    .find(v=>v.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const known = typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);
  const owner = known ? ownerId(token) : null;

  if (request.method === 'GET') {
    const start = url.searchParams.get('start');
    if (!validDay(start)) throw new BookingError(400, 'Choose a valid week.');
    const end = addDays(start, 6);
    const paths = [...new Set([key(start), key(end)])];
    const weeks = await Promise.all(paths.map(readWeek));
    const bookings = weeks.flatMap(week => week.entries)
      .filter(b => b.day >= start && b.day <= end)
      .sort((a,b) => a.day.localeCompare(b.day) || a.start_min - b.start_min)
      .map(({ owner: creator, ...booking }) => ({ ...booking, mine: !!owner && owner === creator }));
    return json({ bookings }, 200, known ? undefined : randomBytes(32).toString('hex'));
  }

  if (!['POST','DELETE'].includes(request.method)) throw new BookingError(405, 'Method not allowed.');
  if (request.headers.get('origin') !== url.origin) throw new BookingError(403, 'Open the booking page to change a reservation.');
  if (!known) throw new BookingError(401, 'Allow cookies and reload the calendar to book.');
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw new BookingError(415, 'Expected JSON.');
  const raw = await request.text();
  if (raw.length > 1200) throw new BookingError(413, 'Booking details are too long.');
  let body;
  try { body = JSON.parse(raw); } catch { throw new BookingError(400, 'Invalid booking details.'); }
  if (!validDay(body?.day)) throw new BookingError(400, 'Choose a valid date.');
  const { day, start, end } = body;
  if (request.method === 'DELETE') {
    if (typeof body.id !== 'string') throw new BookingError(400, 'Choose a booking to cancel.');
    await changeWeek(key(day), entries => {
      const found = entries.find(b => b.id === body.id && b.day === day && b.owner === owner);
      if (!found) throw new BookingError(404, 'Use the browser you booked with to cancel.');
      return entries.filter(b => b !== found);
    });
    return json({ cancelled: true });
  }
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!/^\p{L}{1,5}$/u.test(name) || !Number.isInteger(start) || !Number.isInteger(end) ||
      start < 0 || end > 1440 || start >= end || start % 15 || end % 15) {
    throw new BookingError(400, 'Enter 1–5 initials and choose a valid time in 15-minute steps.');
  }
  const now = new Date(Date.now() + 8 * 3600000).toISOString();
  if (day < now.slice(0, 10) || (day === now.slice(0, 10) && start < +now.slice(11, 13) * 60 + +now.slice(14, 16))) {
    throw new BookingError(400, 'Choose a start time that hasn’t passed.');
  }
  const entry = { id: randomUUID(), owner, name, day, start_min: start, end_min: end };
  await changeWeek(key(day), entries => {
    if (entries.some(b => b.day === day && start < b.end_min && end > b.start_min)) {
      throw new BookingError(409, 'That time overlaps another booking. Choose a free slot.');
    }
    return [...entries, entry];
  });
  return json({ id: entry.id }, 201);
}

export default {
  async fetch(request) {
    try { return await handle(request); }
    catch (error) {
      if (error instanceof BookingError) return json({ message: error.message }, error.status);
      console.error('Booking storage operation failed', error.name, error.code || '', error.status || '');
      return json({ message: 'The shared schedule is unavailable. Please try again.' }, 503);
    }
  }
};
