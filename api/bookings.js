import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { BlobNotFoundError, BlobPreconditionFailedError, get, head, list, put } from '@vercel/blob';

const cookieName = '__Host-l105';
const legacyPrefix = 'bookings/weeks/';
const schedulePath = 'bookings/schedule.json';
const validDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
const addDays = (day, count) => new Date(Date.parse(day) + count * 86400000).toISOString().slice(0, 10);
const monday = day => addDays(day, -((new Date(day).getUTCDay() + 6) % 7));
const legacyKey = day => legacyPrefix + monday(day) + '.json';
const ownerId = token => createHash('sha256').update(token).digest('hex');

class BookingError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function json(data, status = 200, cookie) {
  const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' };
  if (cookie) headers['Set-Cookie'] = cookieName + '=' + cookie + '; Secure; HttpOnly; Path=/; SameSite=Lax; Max-Age=31536000';
  return Response.json(data, { status, headers });
}

const strongEtag = etag => typeof etag === 'string' && /^"[^"]+"$/.test(etag);

async function readBookings(path, forWrite = false) {
  const result = await get(path, {
    access: 'private',
    useCache: false,
    ...(forWrite ? { headers: { 'accept-encoding': 'identity' } } : {})
  });
  if (!result) return null;
  const entries = await new Response(result.stream).json();
  if (!Array.isArray(entries)) throw Error('Unexpected booking data format');

  let etag = result.blob.etag;
  if (forWrite && !strongEtag(etag)) {
    // Delivery can weaken a compressed response's ETag. Only use the storage
    // ETag after confirming it belongs to the version we just read.
    const metadata = await head(path);
    if (!strongEtag(metadata.etag) || etag?.replace(/^W\//, '') !== metadata.etag) {
      throw new BlobPreconditionFailedError();
    }
    etag = metadata.etag;
  }
  return { entries, etag };
}

async function readLegacyWeeks(start, end) {
  const paths = [...new Set([legacyKey(start), legacyKey(end)])];
  const weeks = await Promise.all(paths.map(path => readBookings(path)));
  return weeks.flatMap(week => week?.entries ?? []);
}

async function readLegacySchedule() {
  const entries = [];
  let cursor;
  do {
    const page = await list({ prefix: legacyPrefix, cursor, limit: 20 });
    const weeks = await Promise.all(page.blobs.map(async ({ pathname }) => {
      const week = await readBookings(pathname);
      if (!week) throw Error('A legacy booking file could not be read');
      return week;
    }));
    for (const week of weeks) entries.push(...week.entries);
    if (page.hasMore && !page.cursor) throw Error('Could not page through legacy booking files');
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return entries;
}

async function changeSchedule(change) {
  // One conditional write keeps moves atomic, including moves between calendar weeks.
  // Before the first successful write, the old weekly files still provide the schedule.
  for (let attempt = 0; attempt < 6; attempt++) {
    let current;
    try {
      current = await readBookings(schedulePath, true);
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError || error instanceof BlobNotFoundError) continue;
      throw error;
    }
    const entries = current?.entries ?? await readLegacySchedule();
    const next = change(entries);
    try {
      await put(schedulePath, JSON.stringify(next), {
        access: 'private', contentType: 'application/json', addRandomSuffix: false,
        ...(current ? { allowOverwrite: true, ifMatch: current.etag } : { allowOverwrite: false })
      });
      return;
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError) continue;
      if (!current && await readBookings(schedulePath)) continue;
      throw error;
    }
  }
  throw new BookingError(409, 'The schedule changed. Refresh and try again.');
}

function validateTime(day, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end) ||
      start < 0 || end > 1440 || start >= end || start % 15 || end % 15) {
    throw new BookingError(400, 'Choose a valid start and end in 15-minute steps.');
  }
  const now = new Date(Date.now() + 8 * 3600000).toISOString();
  const minute = +now.slice(11, 13) * 60 + +now.slice(14, 16);
  if (day < now.slice(0, 10) || (day === now.slice(0, 10) && start < minute)) {
    throw new BookingError(400, 'Choose a start time that hasn’t passed.');
  }
}

function checkAvailability(entries, day, start, end, ignoredId) {
  if (entries.some(b => (ignoredId === undefined || b.id !== ignoredId) && b.day === day && start < b.end_min && end > b.start_min)) {
    throw new BookingError(409, 'That time overlaps another booking. Choose a free slot.');
  }
}

function ownedBooking(entries, id, owner, previous) {
  const booking = entries.find(b => b.id === id && b.owner === owner);
  if (!booking) throw new BookingError(404, 'Open the browser profile used to make this booking, or check whether it was cancelled.');
  if (booking.day !== previous.day ||
      (previous.start !== undefined && booking.start_min !== previous.start) ||
      (previous.end !== undefined && booking.end_min !== previous.end) ||
      (previous.name !== undefined && booking.name !== previous.name)) {
    throw new BookingError(409, 'This booking changed. Close this window and open the booking again.');
  }
  return booking;
}

function bookingName(value) {
  const name = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (name.length > 60 || !/\p{L}/u.test(name) || /\p{Cc}/u.test(name)) {
    throw new BookingError(400, 'Enter a name of up to 60 characters.');
  }
  return name;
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
    const schedule = await readBookings(schedulePath);
    const bookings = (schedule?.entries ?? await readLegacyWeeks(start, end))
      .filter(b => b.day >= start && b.day <= end)
      .sort((a,b) => a.day.localeCompare(b.day) || a.start_min - b.start_min)
      .map(({ owner: creator, ...booking }) => ({ ...booking, mine: !!owner && owner === creator }));
    return json({ bookings }, 200, known ? undefined : randomBytes(32).toString('hex'));
  }

  if (!['POST', 'PATCH', 'DELETE'].includes(request.method)) throw new BookingError(405, 'Method not allowed.');
  if (request.headers.get('origin') !== url.origin) throw new BookingError(403, 'Open the booking page to change a reservation.');
  if (!known) throw new BookingError(401, 'Allow cookies and reload the calendar to book.');
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw new BookingError(415, 'Expected JSON.');
  const raw = await request.text();
  if (raw.length > 1200) throw new BookingError(413, 'Booking details are too long.');
  let body;
  try { body = JSON.parse(raw); } catch { throw new BookingError(400, 'Invalid booking details.'); }
  if (!validDay(body?.day)) throw new BookingError(400, 'Choose a valid date.');
  const { day, start, end, id } = body;
  if (request.method === 'DELETE') {
    if (typeof id !== 'string') throw new BookingError(400, 'Choose a booking to cancel.');
    await changeSchedule(entries => {
      const booking = ownedBooking(entries, id, owner, body);
      return entries.filter(b => b !== booking);
    });
    return json({ cancelled: true });
  }

  if (request.method === 'PATCH') {
    const { previous } = body;
    if (typeof id !== 'string' || !validDay(previous?.day) ||
        !Number.isInteger(previous.start) || !Number.isInteger(previous.end)) {
      throw new BookingError(400, 'Choose a booking to update.');
    }
    const name = body.name === undefined ? undefined : bookingName(body.name);
    const renameOnly = name !== undefined && day === previous.day && start === previous.start && end === previous.end;
    if (!renameOnly) validateTime(day, start, end);

    await changeSchedule(entries => {
      const booking = ownedBooking(entries, id, owner, previous);
      if (!renameOnly) checkAvailability(entries, day, start, end, id);
      const updated = { ...booking, day, start_min: start, end_min: end, ...(name === undefined ? {} : { name }) };
      return entries.map(b => b === booking ? updated : b);
    });
    return json(name === undefined ? { id } : { id, name });
  }

  validateTime(day, start, end);
  const name = bookingName(body.name);
  const entry = { id: randomUUID(), owner, name, day, start_min: start, end_min: end };
  await changeSchedule(entries => {
    checkAvailability(entries, day, start, end);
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
