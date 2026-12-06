import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { BlobNotFoundError, BlobPreconditionFailedError, get, head, list, put } from '@vercel/blob';

const cookieName = '__Host-l105';
const legacyPrefix = 'bookings/weeks/';
const schedulePath = 'bookings/schedule.json';
const activityKind = 'weekly-activity';
const validDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day) &&
  Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
const addDays = (day, count) => new Date(Date.parse(day) + count * 86400000).toISOString().slice(0, 10);
const monday = day => addDays(day, -((new Date(day).getUTCDay() + 6) % 7));
const legacyKey = day => legacyPrefix + monday(day) + '.json';
const ownerId = token => createHash('sha256').update(token).digest('hex');
const hkWeek = (now = Date.now()) => monday(new Date(now + 8 * 3600000).toISOString().slice(0, 10));
const activityOf = rows => rows.find(row => row.kind === activityKind);
const bookingChangesFor = (activity, week) => ({
  week,
  count: activity?.bookingChanges?.[week] ?? 0,
  refreshes: activity?.refreshes?.[week] ?? 0
});

class BookingError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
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

async function changeSchedule(change, counter = 'bookingChanges') {
  // Keep the booking, history event and change count in one conditional write.
  // The activity row has no booking date, so older versions can still read the array.
  const actionId = randomUUID();
  let result;

  for (let attempt = 0; attempt < 6; attempt++) {
    let current;
    try {
      current = await readBookings(schedulePath, true);
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError || error instanceof BlobNotFoundError) continue;
      throw error;
    }

    const rows = current?.entries ?? await readLegacySchedule();
    const activity = activityOf(rows);
    if (activity?.recentActions.includes(actionId)) return result;
    const entries = rows.filter(row => row.kind !== activityKind);
    const now = Date.now();
    const changedAt = new Date(now).toISOString();
    const changeWeek = hkWeek(now);
    let update;
    try {
      update = change(entries, changedAt);
    } catch (error) {
      if (!(error instanceof BookingError)) throw error;
      return { rows, status: error.status, data: { message: error.message, code: error.code } };
    }
    if (!update.entries) return { rows, data: update.data };

    const counts = activity?.[counter];
    const history = activity?.history ?? [];
    const nextActivity = {
      ...activity,
      kind: activityKind,
      [counter]: { ...counts, [changeWeek]: (counts?.[changeWeek] ?? 0) + 1 },
      history: update.event ? [...history, update.event] : history,
      recentActions: [...(activity?.recentActions ?? []).slice(-63), actionId]
    };
    const next = [...update.entries, nextActivity];
    result = { rows: next, status: update.status, data: update.data };

    try {
      await put(schedulePath, JSON.stringify(next), {
        access: 'private', contentType: 'application/json', addRandomSuffix: false,
        ...(current ? { allowOverwrite: true, ifMatch: current.etag } : { allowOverwrite: false })
      });
      return result;
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError) continue;
      const saved = await readBookings(schedulePath);
      if (saved && activityOf(saved.entries)?.recentActions.includes(actionId)) return result;
      if (!current && saved) continue;
      throw error;
    }
  }
  throw new BookingError(409, 'The schedule changed. Refresh and try again.');
}

function weekData(rows, start, owner) {
  const end = addDays(start, 6);
  const inWeek = day => day >= start && day <= end;
  const activity = activityOf(rows);
  return {
    bookings: rows.filter(b => inWeek(b.day))
      .sort((a,b) => a.day.localeCompare(b.day) || a.start_min - b.start_min)
      .map(({ owner: creator, ...booking }) => ({ ...booking, mine: !!owner && owner === creator })),
    history: (activity?.history ?? [])
      .filter(event => inWeek(event.before.day) || inWeek(event.after?.day))
      .toReversed(),
    clicks: bookingChangesFor(activity, hkWeek())
  };
}

const startOfDay = day => Date.parse(day + 'T00:00:00+08:00');
const minuteMs = 60000;

function validateTime(day, start, end, changedAt) {
  if (!Number.isInteger(start) || !Number.isInteger(end) ||
      start < 0 || end > 1440 || start >= end || start % 15 || end % 15) {
    throw new BookingError(400, 'Choose a valid start and end in 15-minute steps.');
  }
  if (startOfDay(day) + start * minuteMs < Date.parse(changedAt)) {
    throw new BookingError(400, 'Choose a start time that hasn’t passed.');
  }
}

function checkAvailability(entries, day, start, end, ignoredId) {
  if (entries.some(b => (ignoredId === undefined || b.id !== ignoredId) && b.day === day && start < b.end_min && end > b.start_min)) {
    throw new BookingError(409, 'This slot was just booked. Please choose another time.', 'overlap');
  }
}

function currentBooking(entries, id, previous) {
  const booking = entries.find(b => b.id === id);
  if (!booking) throw new BookingError(404, 'This booking has already been cancelled. The timetable is up to date.', 'stale-booking');
  if (booking.day !== previous.day ||
      (previous.start !== undefined && booking.start_min !== previous.start) ||
      (previous.end !== undefined && booking.end_min !== previous.end) ||
      (previous.name !== undefined && booking.name !== previous.name)) {
    throw new BookingError(409, 'Someone changed this booking. Close this window to see the updated timetable.', 'stale-booking');
  }
  return booking;
}

function requireUpcoming(booking, changedAt) {
  if (startOfDay(booking.day) + booking.start_min * minuteMs <= Date.parse(changedAt)) {
    throw new BookingError(409, 'This booking has already started. It can only be checked out while it is in progress.', 'booking-locked');
  }
}

function bookingName(value) {
  const name = typeof value === 'string' ? value.trim().normalize('NFC') : '';
  if (name.length > 60 || !/\p{L}/u.test(name) || /\p{Cc}/u.test(name)) {
    throw new BookingError(400, 'Enter a name of up to 60 characters.');
  }
  return name;
}

function bookingSnapshot({ day, start_min, end_min, name }) {
  return { day, start_min, end_min, name };
}

function applyBookingAction(method, body, entries, owner, changedAt) {
  if (!validDay(body?.day)) throw new BookingError(400, 'Choose a valid date.');
  const { day, start, end, id } = body;
  if (method === 'DELETE') {
    if (typeof id !== 'string') throw new BookingError(400, 'Choose a booking to cancel.');
    const booking = currentBooking(entries, id, body);
    requireUpcoming(booking, changedAt);
    return {
      entries: entries.filter(b => b !== booking),
      event: { type: 'cancelled', changedAt, before: bookingSnapshot(booking) },
      data: { cancelled: true }
    };
  }

  if (method === 'PATCH') {
    const { previous } = body;
    if (typeof id !== 'string' || !validDay(previous?.day) ||
        !Number.isInteger(previous.start) || !Number.isInteger(previous.end)) {
      throw new BookingError(400, 'Choose a booking to update.');
    }
    const booking = currentBooking(entries, id, previous);
    if (body.action === 'check-out') {
      const minute = (Date.parse(changedAt) - startOfDay(booking.day)) / minuteMs;
      if (booking.checkedOutAt || minute < booking.start_min || minute >= booking.end_min) {
        throw new BookingError(409, 'Only a booking in progress can be checked out.', 'checkout-unavailable');
      }
      const updated = { ...booking, end_min: Math.max(booking.start_min + 1, Math.ceil(minute)), checkedOutAt: changedAt };
      return {
        entries: entries.map(b => b === booking ? updated : b),
        event: { type: 'checked-out', changedAt, before: bookingSnapshot(booking), after: bookingSnapshot(updated) },
        data: { id }
      };
    }

    requireUpcoming(booking, changedAt);
    const name = body.name === undefined ? undefined : bookingName(body.name);
    const moved = day !== previous.day || start !== previous.start || end !== previous.end;
    const renameOnly = name !== undefined && !moved;
    if (!renameOnly) validateTime(day, start, end, changedAt);

    const data = name === undefined ? { id } : { id, name };
    if (!moved && (name === undefined || name === booking.name)) return { data: { ...data, unchanged: true } };
    if (!renameOnly) checkAvailability(entries, day, start, end, id);
    const updated = { ...booking, day, start_min: start, end_min: end, ...(name === undefined ? {} : { name }) };
    return {
      entries: entries.map(b => b === booking ? updated : b),
      event: moved ? {
        type: 'rescheduled', changedAt, before: bookingSnapshot(booking), after: bookingSnapshot(updated)
      } : undefined,
      data
    };
  }

  validateTime(day, start, end, changedAt);
  const name = bookingName(body.name);
  checkAvailability(entries, day, start, end);
  const entry = { id: randomUUID(), owner, name, day, start_min: start, end_min: end };
  return { entries: [...entries, entry], data: { id: entry.id }, status: 201 };
}

async function readWeek(start, owner, refresh = false) {
  if (!validDay(start)) throw new BookingError(400, 'Choose a valid week.');
  const cookie = owner ? undefined : randomBytes(32).toString('hex');
  let refreshUnconfirmed = false;
  if (refresh) {
    try {
      const { rows } = await changeSchedule(entries => ({ entries }), 'refreshes');
      return json(weekData(rows, start, owner), 200, cookie);
    } catch (error) {
      console.error('Could not record timetable refresh', error.name);
      refreshUnconfirmed = true;
    }
  }
  const schedule = await readBookings(schedulePath);
  const rows = schedule?.entries ?? await readLegacyWeeks(start, addDays(start, 6));
  return json({
    ...weekData(rows, start, owner),
    ...(refreshUnconfirmed ? { refreshUnconfirmed } : {})
  }, 200, cookie);
}

async function handle(request) {
  const url = new URL(request.url);
  const token = (request.headers.get('cookie') || '').split(';').map(v=>v.trim())
    .find(v=>v.startsWith(cookieName + '='))?.slice(cookieName.length + 1);
  const known = typeof token === 'string' && /^[a-f0-9]{64}$/.test(token);
  const owner = known ? ownerId(token) : null;

  if (request.method === 'GET') return readWeek(url.searchParams.get('start'), owner);

  if (!['POST', 'PATCH', 'DELETE'].includes(request.method)) throw new BookingError(405, 'Method not allowed.');
  if (request.headers.get('origin') !== url.origin) throw new BookingError(403, 'Open the booking page to change a reservation.');
  if (!request.headers.get('content-type')?.startsWith('application/json')) throw new BookingError(415, 'Expected JSON.');
  const raw = await request.text();
  if (raw.length > 1200) throw new BookingError(413, 'Booking details are too long.');
  let body;
  try { body = JSON.parse(raw); } catch { throw new BookingError(400, 'Invalid booking details.'); }

  // Tabs that still have the previous frontend can load the week without a write.
  if (request.method === 'POST' && body?.action === 'view-week') return readWeek(body.start, owner);
  if (request.method === 'POST' && body?.action === 'refresh-week') return readWeek(body.start, owner, true);

  const result = await changeSchedule((entries, changedAt) => {
    if (request.method === 'POST' && !known) {
      throw new BookingError(401, 'Allow cookies and reload the calendar to book.');
    }
    return applyBookingAction(request.method, body, entries, owner, changedAt);
  });
  const viewStart = result.data?.code === 'stale-booking' && request.method === 'PATCH'
    ? monday(body.previous.day) : body?.view;
  const view = validDay(body?.view) && validDay(viewStart) ? weekData(result.rows, viewStart, owner) : undefined;
  return json({
    ...result.data,
    clicks: bookingChangesFor(activityOf(result.rows), hkWeek()),
    ...(view ? { schedule: view } : {})
  }, result.status);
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
