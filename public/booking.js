'use strict';

const $ = id => document.getElementById(id);
const dialog = $('booking-dialog');
const form = $('booking-form');
const days = $('days');
const subscribeButton = $('subscribe');
let horizontal = location.pathname === '/';
function setLayout(sideways) {
  drag?.cancel();
  rememberTime();
  horizontal = sideways;
  document.body.classList.toggle('horizontal', sideways);
  $('horizontal').setAttribute('aria-pressed', String(sideways));
  $('vertical').setAttribute('aria-pressed', String(!sideways));
  if (ready) {
    renderTimeline(renderedWeek, weekBookings);
    refreshBookingStates();
  }
}
for (const id of ['horizontal', 'vertical']) {
  $(id).onclick = () => {
    if (horizontal === (id === 'horizontal')) return;
    history.replaceState(null, '', (horizontal ? '/timetable' : '/') + location.search + location.hash);
    setLayout(!horizontal);
  };
}
const theme = $('theme');
try { theme.value = localStorage.getItem('l105-theme') || 'Blue'; } catch {}
if (!theme.value) theme.value = 'Blue';
document.body.dataset.theme = theme.value;
theme.onchange = () => {
  document.body.dataset.theme = theme.value;
  try { localStorage.setItem('l105-theme', theme.value); } catch {}
};
const dayMs = 86400000;
const dayMinutes = 1440;
const step = 15;
const dayLabel = { weekday: 'short', day: 'numeric', month: 'short' };
const namesKey = 'l105-booking-names';

const hktNow = () => new Date(Date.now() + 8 * 3600000).toISOString();
const today = () => hktNow().slice(0, 10);
const minuteOfDay = stamp => +stamp.slice(11, 13) * 60 + +stamp.slice(14, 16);
const addDays = (day, count) => new Date(Date.parse(day) + count * dayMs).toISOString().slice(0, 10);
const monday = day => addDays(day, -((new Date(day).getUTCDay() + 6) % 7));
const time = minute => [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, '0')).join(':');
const formatDate = (day, options) => new Intl.DateTimeFormat('en-HK', { ...options, timeZone: 'UTC' }).format(new Date(day));
const timeRange = (start, end) => time(start) + '–' + time(end);

let week = monday(today());
let activeDay = today();
let renderedWeek;
let firstMinute = 540;
function rememberTime() {
  const grid = days.querySelector('.timeline-grid');
  if (!grid) return;
  const scroll = grid.parentElement;
  const offset = horizontal ? scroll.scrollLeft : scroll.scrollTop;
  const size = horizontal ? grid.offsetWidth : grid.offsetHeight;
  if (size) firstMinute = offset / size * dayMinutes;
}
let weekBookings = [];
let renderedSignature;
let requestVersion = 0;
let ready = false;
let refreshNotice;
let busy = false;
let drag = null;
let dragMode = false;
let releaseClickPending = false;
let currentBooking;
let dialogMode;
let dialogBookingState;
let staleDialog = false;
let savedNames = readNames();
let weeklyChanges;

function el(tag, text, className) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function status(message, error = false) {
  refreshNotice = undefined;
  const note = $('status');
  note.className = error ? 'error' : '';
  note.hidden = !message;
  note.textContent = message;
}

async function requestJson(path, method, body) {
  const options = { method, cache: 'no-store' };
  if (body) {
    options.headers = { 'Content-Type': 'application/json' };
    options.body = JSON.stringify(body);
  }
  const response = await fetch(path, options);
  const result = await response.json().catch(() => null);
  if (result?.clicks) showChangeCount(result.clicks);
  if (!response.ok) {
    throw Object.assign(Error(result?.message || 'Could not update the schedule. Please try again.'), {
      code: result?.code, schedule: result?.schedule
    });
  }
  return result;
}

async function api(method, body, start = week) {
  const path = '/api/bookings' + (method === 'GET' ? '?start=' + encodeURIComponent(start) : '');
  const result = await requestJson(path, method, body);
  const isWeekRead = method === 'GET' || body?.action === 'refresh-week';
  const confirmed = isWeekRead ? Array.isArray(result?.bookings)
    : method === 'DELETE' ? result?.cancelled === true
    : method === 'PATCH' ? result?.id === body.id && (body.name === undefined || result.name === body.name)
    : typeof result?.id === 'string' && result.id.length > 0;
  if (!confirmed) {
    throw Error(isWeekRead ? 'Could not read the schedule. Please try again.'
      : 'Could not confirm the change. Refresh the calendar before trying again.');
  }
  return result;
}

if (subscribeButton) {
  const subscriptionDialog = $('subscription-dialog');
  const subscriptionStatus = $('subscription-status');
  const subscriptionOptions = $('subscription-options');
  const subscriptionUrl = $('subscription-url');
  const subscriptionForm = $('subscription-form');
  const namePicker = $('subscription-name');
  const getLink = $('get-calendar-link');
  let version = 0;

  const showSubscriptionStatus = (text, error = false) => {
    subscriptionStatus.className = error ? 'muted error' : 'muted';
    subscriptionStatus.textContent = text;
  };
  const stillOpen = current => current === version && subscriptionDialog.open;

  subscribeButton.onclick = async () => {
    const current = ++version;
    subscriptionForm.hidden = true;
    subscriptionOptions.hidden = true;
    showSubscriptionStatus('Loading your booking names…');
    subscriptionDialog.showModal();
    try {
      const result = await requestJson('/api/bookings?subscription=names', 'GET');
      if (!stillOpen(current)) return;
      if (!Array.isArray(result?.names)) throw Error('Could not load your booking names. Please try again.');
      if (!result.names.length) {
        showSubscriptionStatus('Make a booking in this browser to create your calendar link.');
        return;
      }
      namePicker.replaceChildren(new Option('Select your name', ''), ...result.names.map(name => new Option(name, name)));
      if (result.names.length === 1) namePicker.value = result.names[0];
      namePicker.disabled = false;
      getLink.disabled = !namePicker.value;
      subscriptionForm.hidden = false;
      showSubscriptionStatus('');
    } catch (error) {
      if (stillOpen(current)) showSubscriptionStatus(error.message, true);
    }
  };

  namePicker.onchange = () => {
    subscriptionOptions.hidden = true;
    getLink.disabled = !namePicker.value;
    showSubscriptionStatus('');
  };

  subscriptionForm.onsubmit = async event => {
    event.preventDefault();
    const current = version;
    const name = namePicker.value;
    if (!name || getLink.disabled) return;
    namePicker.disabled = true;
    getLink.disabled = true;
    subscriptionOptions.hidden = true;
    showSubscriptionStatus('Getting your calendar link…');
    try {
      const result = await requestJson('/api/bookings', 'POST', { action: 'calendar-subscription', name });
      if (!stillOpen(current)) return;
      const calendarPath = result?.calendarPath;
      if (!/^\/api\/bookings\?calendar=[a-f0-9]{64}$/.test(calendarPath)) {
        throw Error('Could not get your calendar link. Please try again.');
      }
      const url = new URL(calendarPath, location.origin);
      subscriptionUrl.value = url.href;
      $('subscribe-apple').href = url.href.replace(/^https?:/, 'webcal:');
      subscriptionOptions.hidden = false;
      showSubscriptionStatus('Your calendar link is ready.');
    } catch (error) {
      if (stillOpen(current)) showSubscriptionStatus(error.message, true);
    } finally {
      if (stillOpen(current)) {
        namePicker.disabled = false;
        getLink.disabled = false;
      }
    }
  };

  $('copy-subscription').onclick = async () => {
    try {
      await navigator.clipboard.writeText(subscriptionUrl.value);
      showSubscriptionStatus('Calendar link copied.');
    } catch {
      subscriptionUrl.focus();
      subscriptionUrl.select();
      showSubscriptionStatus('Copy the selected calendar link.');
    }
  };
}

const activityTotal = activity => activity.count + (activity.refreshes ?? 0);

function showChangeCount(clicks) {
  if (clicks && (!weeklyChanges || clicks.week > weeklyChanges.week ||
      (clicks.week === weeklyChanges.week && activityTotal(clicks) >= activityTotal(weeklyChanges)))) {
    weeklyChanges = clicks;
  }
  if (!weeklyChanges) return;
  const current = weeklyChanges.week >= monday(today()) ? weeklyChanges : { count: 0, refreshes: 0 };
  const refreshes = current.refreshes ?? 0;
  const total = activityTotal(current);
  const counter = $('weekly-clicks');
  const text = total + (total === 1 ? ' booking action' : ' booking actions') + ' this week · ' +
    current.count + ' saved · ' + refreshes + (refreshes === 1 ? ' refresh' : ' refreshes');
  if (counter.textContent !== text) counter.textContent = text;
}

function historyLine(booking) {
  return summary(booking.day, booking.start_min, booking.end_min);
}

function renderHistory(events) {
  const history = $('week-history');
  if (!history) return;
  if (!events.length) {
    history.replaceChildren(el('p', 'No cancellations, reschedules or early checkouts this week.', 'muted'));
    return;
  }
  const list = el('ul', undefined, 'history-list');
  for (const event of events) {
    const item = el('li');
    const action = { rescheduled: 'Rescheduled', cancelled: 'Cancelled', 'checked-out': 'Checked out early' }[event.type];
    const title = el('strong', action + ' · ' + event.before.name);
    const times = historyLine(event.before) + (event.after ? ' → ' + historyLine(event.after) : '');
    const changed = new Intl.DateTimeFormat('en-HK', {
      month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Hong_Kong'
    }).format(new Date(event.changedAt));
    const timestamp = el('time', 'Changed ' + changed + ' HKT', 'muted');
    timestamp.dateTime = event.changedAt;
    item.append(title, el('p', times), timestamp);
    list.append(item);
  }
  history.replaceChildren(list);
}

function renderHoodTime(bookings) {
  const totals = $('week-totals');
  if (!totals) return;
  const byName = new Map();
  for (const { name, start_min, end_min } of bookings) {
    const key = name.trim().normalize('NFC').toLowerCase();
    const person = byName.get(key) ?? { name, minutes: 0 };
    person.minutes += end_min - start_min;
    byName.set(key, person);
  }
  if (!byName.size) {
    totals.replaceChildren(el('p', 'No scheduled hood time this week.', 'muted'));
    return;
  }
  const table = el('table', undefined, 'hood-totals');
  const head = table.createTHead().insertRow();
  for (const heading of ['Booking name', 'Time']) {
    const cell = el('th', heading);
    cell.scope = 'col';
    head.append(cell);
  }
  const body = table.createTBody();
  for (const { name, minutes } of [...byName.values()].sort((a,b) => b.minutes - a.minutes || a.name.localeCompare(b.name))) {
    const row = body.insertRow();
    row.insertCell().textContent = name;
    row.insertCell().textContent = Math.floor(minutes / 60) + ' h ' + String(minutes % 60).padStart(2, '0') + ' min';
  }
  totals.replaceChildren(table);
}

function showWeekLabel(requested) {
  $('week').textContent = formatDate(requested, { day: 'numeric', month: 'short' }) +
    ' to ' + formatDate(addDays(requested, 6), { day: 'numeric', month: 'short', year: 'numeric' });
}

function acceptWeek(requested, result) {
  showWeekLabel(requested);
  displayWeek(requested, result.bookings);
  renderHistory(result.history ?? []);
  ready = true;
  if (subscribeButton) subscribeButton.disabled = false;
}

function displayWeek(requested, bookings) {
  const signature = JSON.stringify(bookings);
  if (ready && requested === renderedWeek && signature === renderedSignature) return;

  const focusedBooking = document.activeElement?.dataset.bookingId;
  rememberTime();
  renderTimeline(requested, bookings);
  renderedWeek = requested;
  renderedSignature = signature;
  weekBookings = bookings;
  refreshBookingStates();
  renderHoodTime(bookings);
  if (focusedBooking) {
    const button = [...days.querySelectorAll('[data-booking-id]')]
      .find(button => button.dataset.bookingId === focusedBooking);
    (button ?? days.querySelector('.timeline-scroll') ?? $('new')).focus({ preventScroll: true });
  }
}

async function load(mutationMessage = '', refresh = false) {
  if (drag || dialog.open || (busy && !mutationMessage)) return;
  const version = ++requestVersion;
  const requested = week;
  if (renderedWeek !== requested) {
    rememberTime();
    $('occupancy').textContent = '';
    ready = false;
    renderedWeek = undefined;
    weekBookings = [];
    $('new').disabled = true;
    showWeekLabel(requested);
    $('day-picker')?.replaceChildren();
    days.replaceChildren(el('p', 'Loading bookings…', 'loading'));
    $('week-history')?.replaceChildren(el('p', 'Loading history…', 'muted'));
    $('week-totals')?.replaceChildren(el('p', 'Loading weekly totals…', 'muted'));
  }
  days.setAttribute('aria-busy', 'true');
  $('refresh').disabled = true;
  try {
    const read = () => refresh
      ? api('POST', { action: 'refresh-week', start: requested })
      : api('GET', null, requested);
    // Serialise initial requests from two tabs so a newly issued owner cookie is shared.
    const result = !ready && navigator.locks ? await navigator.locks.request('l105-booking-session', read) : await read();
    if (version !== requestVersion || drag || dialog.open || (busy && !mutationMessage)) return;

    acceptWeek(requested, result);
    if (result.refreshUnconfirmed) status('Calendar refreshed. The activity count could not be confirmed.', true);
    else if (refreshNotice !== undefined) status(refreshNotice);
  } catch (error) {
    if (version !== requestVersion) return;
    if (!ready) {
      days.replaceChildren(el('p', 'Could not load bookings. Select Refresh to retry.', 'loading error'));
      $('week-history')?.replaceChildren(el('p', 'History is unavailable.', 'muted'));
      $('week-totals')?.replaceChildren(el('p', 'Weekly totals are unavailable.', 'muted'));
    }
    const confirmed = mutationMessage || refreshNotice || '';
    status(confirmed ? confirmed + ' Could not refresh the calendar.' : error.message, true);
    refreshNotice = confirmed;
  } finally {
    if (version === requestVersion) {
      days.setAttribute('aria-busy', 'false');
      $('refresh').disabled = false;
      $('new').disabled = !canCreate();
    }
  }
}

function showWeek(day) {
  if (busy) return;
  week = monday(day);
  activeDay = day;
  if (ready && renderedWeek === week) {
    selectDay(day);
    return;
  }
  status('');
  return load();
}

$('prev').onclick = () => showWeek(addDays(week, -7));
$('next').onclick = () => showWeek(addDays(week, 7));
$('now').onclick = () => showWeek(today());
$('refresh').onclick = () => load('', true);

function colorBooking(button, name) {
  const normalized = name.normalize('NFKC').trim().toUpperCase();
  if (normalized === 'RESERVED') return;
  let hash = 2166136261;
  for (const character of normalized) hash = Math.imul(hash ^ character.codePointAt(0), 16777619);
  hash = (hash ^ (hash >>> 16)) >>> 0;
  const hue = hash % 360;
  const saturation = 55 + (Math.floor(hash / 360) % 14);
  const lightness = 91 + (Math.floor(hash / 6120) % 3);
  button.style.setProperty('--slot-bg', 'hsl(' + hue + ' ' + saturation + '% ' + lightness + '%)');
  button.style.setProperty('--slot-edge', 'hsl(' + hue + ' 57% 39%)');
  button.style.setProperty('--slot-text', 'hsl(' + hue + ' 64% 21%)');
}

function bookingState(booking, now = Date.now()) {
  const midnight = Date.parse(booking.day + 'T00:00:00+08:00');
  if (booking.checkedOutAt || now >= midnight + booking.end_min * 60000) return 'past';
  return now >= midnight + booking.start_min * 60000 ? 'in-progress' : 'upcoming';
}

const bookingStateLabel = {
  'in-progress': 'In progress',
  past: 'Past booking · read-only'
};

function refreshBookingStates() {
  const now = Date.now();
  const live = weekBookings.find(item => bookingState(item, now) === 'in-progress');
  $('occupancy').textContent = live ? live.name + ' booked until ' + time(live.end_min) : '';
  const bookingsById = new Map(weekBookings.map(booking => [booking.id, booking]));
  for (const button of days.querySelectorAll('[data-booking-id]')) {
    const state = bookingState(bookingsById.get(button.dataset.bookingId), now);
    if (button.dataset.bookingState === state) continue;
    button.dataset.bookingState = state;
    const base = button.dataset.bookingLabel;
    button.setAttribute('aria-label', bookingStateLabel[state] ? base + ' · ' + bookingStateLabel[state] : base);
  }
  if (dialog.open && currentBooking && !busy && bookingState(currentBooking, now) !== dialogBookingState) {
    openBooking(currentBooking);
  }
}

function bookingButton(booking, className) {
  const range = timeRange(booking.start_min, booking.end_min);
  const button = el('button', undefined, className + (booking.mine ? ' mine' : ''));
  const title = booking.name + ' · ' + range + ' HKT' + (booking.mine ? ' · Your booking' : '');
  button.type = 'button';
  button.dataset.bookingId = booking.id;
  button.title = title;
  button.dataset.bookingLabel = formatDate(booking.day, dayLabel) + ' · ' + title;
  colorBooking(button, booking.name);
  button.onclick = () => openBooking(booking);
  return button;
}

function positionSlot(element, start, end) {
  element.style[horizontal ? 'left' : 'top'] = start / dayMinutes * 100 + '%';
  element.style[horizontal ? 'width' : 'height'] = (end - start) / dayMinutes * 100 + '%';
}

function selectDay(day) {
  activeDay = day;
  for (const element of document.querySelectorAll('[data-day]')) {
    const selected = element.dataset.day === day;
    element.classList.toggle('active', selected);
    if (element.parentElement.id === 'day-picker') element.setAttribute('aria-pressed', String(selected));
  }
  refreshCurrentTime();
}

function refreshCurrentTime() {
  const now = hktNow();
  $('clock').textContent = now.slice(11, 16) + ' HKT';
  const marker = $('current-time');
  if (!marker) return;
  const stamp = hktNow();
  const day = stamp.slice(0, 10);
  const tracks = days.querySelectorAll('.timeline-track');
  const current = [...tracks].find(track => track.dataset.day === day);
  marker.hidden = !current;
  if (current && marker.parentElement !== current) current.append(marker);
  marker.classList.toggle('on-active-day', activeDay === day);
  marker.style[horizontal ? 'left' : 'top'] = minuteOfDay(stamp) / dayMinutes * 100 + '%';
  const label = marker.firstElementChild;
  label.textContent = stamp.slice(11, 16);
  label.dateTime = stamp.slice(0, 16) + '+08:00';
  label.setAttribute('aria-label', 'Current Hong Kong time ' + label.textContent);
  for (const track of tracks) {
    track.classList.toggle('today', track.dataset.day === day);
    track.classList.toggle('bookable', track.dataset.day >= day);
  }
  for (const heading of days.querySelectorAll('.timeline-head .day')) {
    heading.classList.toggle('today', heading.dataset.day === day);
  }
}

function tickCurrentTime() {
  showChangeCount();
  refreshCurrentTime();
  refreshBookingStates();
  setTimeout(tickCurrentTime, 60000 - Date.now() % 60000);
}

function setDragMode(enabled) {
  dragMode = enabled;
  $('touch-select')?.setAttribute('aria-pressed', String(enabled));
  days.querySelector('.timeline-scroll')?.classList.toggle('selecting', enabled);
}

function renderTimeline(current, bookings) {
  const scroll = el('div', undefined, 'timeline-scroll');
  scroll.tabIndex = 0;
  scroll.setAttribute('aria-label', 'Weekly booking timetable, scroll ' + (horizontal ? 'right' : 'down') + ' for later times');
  const head = el('div', undefined, 'timeline-head');
  const grid = el('div', undefined, 'timeline-grid');
  const hours = el('div', undefined, 'hours');
  const dayButtons = document.createDocumentFragment();
  head.append(el('span', 'HKT'));
  for (let hour = 0; hour < 24; hour++) hours.append(el('span', time(hour * 60)));
  grid.append(hours);
  for (let i = 0; i < 7; i++) {
    const day = addDays(current, i);
    const daySlots = bookings.filter(b => b.day === day);
    const date = el('span', formatDate(day, dayLabel), 'day' + (day === today() ? ' today' : ''));
    date.dataset.day = day;
    date.replaceChildren(formatDate(day, { weekday: 'short' }), el('b', String(new Date(day).getUTCDate())));
    head.append(date);

    const picker = el('button', formatDate(day, { weekday: 'short' }));
    picker.type = 'button';
    picker.dataset.day = day;
    picker.setAttribute('aria-label', formatDate(day, dayLabel));
    picker.append(el('span', String(new Date(day).getUTCDate())));
    picker.onclick = () => { selectDay(day); status(''); };
    dayButtons.append(picker);

    const track = el('div', undefined, 'timeline-track' + (day === today() ? ' today' : ''));
    track.dataset.day = day;
    if (day >= today()) track.classList.add('bookable');
    for (const booking of daySlots) {
      const button = bookingButton(booking, 'booking');
      button.append(el('span', booking.name));
      const duration = booking.end_min - booking.start_min;
      if (duration <= 30) button.classList.add('short');
      if (duration < 75) button.classList.add('compact');
      if (booking.end_min - booking.start_min >= 30) {
        button.append(el('span', timeRange(booking.start_min, booking.end_min), 'booking-time'));
      }
      positionSlot(button, booking.start_min, booking.end_min);
      if (booking.checkedOutAt) button.classList.add('checked-out');
      track.append(button);
    }
    track.addEventListener('pointerdown', event => startDrag(event, scroll, track, day, daySlots));
    grid.append(track);
  }
  const marker = el('div');
  marker.id = 'current-time';
  marker.hidden = true;
  marker.append(el('time'));
  grid.append(marker);
  scroll.append(head, grid);
  $('day-picker').replaceChildren(dayButtons);
  days.replaceChildren(scroll);
  selectDay(activeDay);
  setDragMode(dragMode);
  jumpToMinute(firstMinute);
}

function jumpToMinute(minute) {
  const grid = days.querySelector('.timeline-grid');
  if (!grid) return;
  if (horizontal) grid.parentElement.scrollLeft = grid.offsetWidth * minute / dayMinutes;
  else grid.parentElement.scrollTop = grid.offsetHeight * minute / dayMinutes;
}

for (const button of document.querySelectorAll('[data-hour]')) {
  button.onclick = () => jumpToMinute(Number(button.dataset.hour) * 60);
}
$('jump-current')?.addEventListener('click', async () => {
  if (busy) return;
  const day = today();
  await showWeek(day);
  if (renderedWeek === monday(day)) jumpToMinute(Math.max(0, minuteOfDay(hktNow()) - 30));
});
$('touch-select')?.addEventListener('click', () => setDragMode(!dragMode));

if (matchMedia('(any-pointer: coarse)').matches) {
  $('timeline-hint').textContent = 'Tap a free time to book, or use Drag to select for a longer slot.';
}

function slotIssue(day, start, end, bookings) {
  if (Date.parse(day + 'T00:00:00+08:00') + start * 60000 < Date.now()) {
    return 'Choose a start time that hasn’t passed.';
  }
  if (bookings.some(b => b.start_min < end && b.end_min > start)) {
    return 'That time overlaps another booking. Choose a free slot.';
  }
  return '';
}

function startDrag(event, scroll, track, day, bookings) {
  if (!event.isPrimary || event.button !== 0 || event.target.closest('button') ||
      drag || busy || !ready || renderedWeek !== week || day < today()) return;

  const touch = event.pointerType === 'touch';
  const canDrag = !touch || dragMode;
  if (!touch) event.preventDefault();
  const pointer = event.pointerId;
  const coordinate = event => horizontal ? event.clientX : event.clientY;
  const axis = horizontal ? 'scrollLeft' : 'scrollTop';
  const origin = coordinate(event);
  let position = origin;
  let direction = 0;
  let moved = false;
  let frame = 0;
  let mark;

  function minuteAt(y) {
    const box = track.getBoundingClientRect();
    return Math.max(0, Math.min(dayMinutes, (horizontal ? (y - box.left) / box.width : (y - box.top) / box.height) * dayMinutes));
  }

  const anchor = minuteAt(position);

  function range() {
    const cursor = moved ? minuteAt(position) : anchor;
    const first = Math.min(dayMinutes - step, Math.floor(Math.min(anchor, cursor) / step) * step);
    const last = moved ? Math.round(Math.max(anchor, cursor) / step) * step : first + step;
    return [first, Math.max(first + step, last)];
  }

  function paint() {
    const [start, end] = range();
    if (!mark) {
      mark = el('div', '', 'draft');
      mark.setAttribute('aria-hidden', 'true');
      track.append(mark);
    }
    mark.textContent = timeRange(start, end);
    mark.classList.toggle('invalid', !!slotIssue(day, start, end, bookings));
    positionSlot(mark, start, end);
  }

  function update(event) {
    if (coordinate(event) !== position) direction = Math.sign(coordinate(event) - position);
    position = coordinate(event);
    if (Math.abs(position - origin) > 4) moved = true;
  }

  function move(event) {
    if (event.pointerId !== pointer) return;
    update(event);
    if (canDrag) paint();
  }

  function autoScroll() {
    const box = scroll.getBoundingClientRect();
    const top = horizontal ? box.left + scroll.firstElementChild.offsetWidth : box.top + scroll.firstElementChild.offsetHeight;
    const edge = horizontal ? box.right : box.bottom;
    const delta = direction > 0 && position > edge - 26 ? 8
      : direction < 0 && position < top + 26 ? -8 : 0;
    if (moved && delta) {
      const before = scroll[axis];
      scroll[axis] += delta;
      if (before !== scroll[axis]) paint();
    }
    frame = requestAnimationFrame(autoScroll);
  }

  function stop(event, commit) {
    if (event && event.pointerId !== pointer) return;
    if (event && commit) update(event);
    cancelAnimationFrame(frame);
    track.removeEventListener('pointermove', move);
    track.removeEventListener('pointerup', release);
    track.removeEventListener('pointercancel', abort);
    track.removeEventListener('lostpointercapture', abort);
    if (track.hasPointerCapture(pointer)) track.releasePointerCapture(pointer);
    drag = null;
    mark?.remove();
    if (!commit || (moved && !canDrag)) return;
    if (touch && dragMode) setDragMode(false);

    const [start, end] = range();
    const problem = slotIssue(day, start, end, bookings);
    if (problem) { status(problem, true); return; }
    selectDay(day);
    scroll.focus({ preventScroll: true });
    releaseClickPending = true;
    openNew({ day, start, end });
  }

  const release = event => stop(event, true);
  const abort = event => stop(event, false);
  drag = { cancel: () => stop(null, false) };
  track.setPointerCapture(pointer);
  track.addEventListener('pointermove', move);
  track.addEventListener('pointerup', release);
  track.addEventListener('pointercancel', abort);
  track.addEventListener('lostpointercapture', abort);
  if (canDrag) {
    paint();
    frame = requestAnimationFrame(autoScroll);
  }
}

// WebKit can send the click from a completed touch to the newly opened dialog.
document.addEventListener('pointerdown', () => { releaseClickPending = false; }, true);
document.addEventListener('click', event => {
  if (!releaseClickPending || !event.detail) return;
  releaseClickPending = false;
  if (dialog.open && dialog.contains(event.target)) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
}, true);

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && drag) {
    event.preventDefault();
    drag.cancel();
  }
});

function readNames() {
  try {
    const names = JSON.parse(localStorage.getItem(namesKey) || '[]');
    return Array.isArray(names) ? names.filter(name => typeof name === 'string' && name.trim()) : [];
  } catch {
    return [];
  }
}

function showCustomName() {
  const custom = !$('saved-name').value;
  $('custom-name-field').hidden = !custom;
  $('custom-name').required = custom;
}

function prepareNames() {
  const picker = $('saved-name');
  picker.replaceChildren(...savedNames.map(name => new Option(name, name)), new Option('Add a name…', ''));
  picker.parentElement.hidden = !savedNames.length;
  $('custom-name').value = '';
  showCustomName();
}

$('saved-name').onchange = () => {
  showCustomName();
  if (!$('saved-name').value) $('custom-name').focus();
};

function rememberName(name) {
  savedNames = [name, ...savedNames.filter(saved => saved !== name)];
  try { localStorage.setItem(namesKey, JSON.stringify(savedNames)); }
  catch { /* The name is still available for the current page. */ }
}

for (let minute = 0; minute <= dayMinutes; minute += step) {
  if (minute < dayMinutes) $('start').add(new Option(time(minute), minute));
  if (minute > 0) $('end').add(new Option(time(minute), minute));
}
$('start').onchange = () => {
  const start = Number($('start').value);
  if (Number($('end').value) <= start) $('end').value = Math.min(dayMinutes, start + 30);
};

function setTimes({ day, start, end }) {
  $('date').min = today();
  $('date').value = day;
  $('start').value = start;
  $('end').value = end;
}

function defaultSlot() {
  const day = activeDay < today() ? today() : activeDay;
  const now = hktNow();
  const next = Math.ceil((minuteOfDay(now) + Number(now.slice(17, 23)) / 60) / step) * step;
  if (day === today() && next >= dayMinutes) return { day: addDays(day, 1), start: 540, end: 600 };
  const start = day === today() ? Math.max(540, next) : 540;
  return { day, start, end: Math.min(dayMinutes, start + 60) };
}

function summary(day, start, end) {
  return formatDate(day, dayLabel) + ' · ' + timeRange(start, end) + ' HKT';
}

function snapshot(booking) {
  return { day: booking.day, start: booking.start_min, end: booking.end_min };
}

function setDialog(mode, description) {
  dialogMode = mode;
  staleDialog = false;
  const create = mode === 'create';
  const edit = mode === 'edit';
  const rename = mode === 'rename';
  const view = mode === 'view';
  const cancel = mode === 'cancel';
  const checkout = mode === 'checkout';
  $('dialog-title').textContent = {
    create: 'Confirm booking', edit: 'Reschedule booking', rename: 'Change booking name',
    view: 'Booking details', cancel: 'Cancel this booking?', checkout: 'Check out early?'
  }[mode];
  $('dialog-summary').textContent = description;
  $('dialog-error').textContent = '';
  $('name-fields').hidden = !(create || rename);
  $('saved-name').disabled = !create;
  $('custom-name').disabled = !(create || rename);
  if (rename) {
    $('saved-name').parentElement.hidden = true;
    $('custom-name-field').hidden = false;
    $('custom-name').required = true;
  }
  $('time-fields').hidden = !(create || edit);
  for (const id of ['date', 'start', 'end']) $(id).disabled = !(create || edit);
  $('edit').hidden = !(view && dialogBookingState === 'upcoming');
  $('cancel').hidden = $('edit').hidden;
  $('rename').hidden = $('edit').hidden;
  $('checkout').hidden = !(view && dialogBookingState === 'in-progress');
  $('submit').hidden = view;
  $('submit').disabled = false;
  $('submit').textContent = {
    create: 'Book hood', edit: 'Save new time', rename: 'Save name',
    cancel: 'Yes, cancel booking', checkout: 'Confirm checkout'
  }[mode] || '';
  $('submit').className = cancel ? 'danger' : 'primary';
  $('dismiss').textContent = cancel ? 'Keep booking' : 'Close';
  if (!dialog.open) dialog.showModal();

  const focus = create ? (savedNames.length ? $('saved-name') : $('custom-name'))
    : rename ? $('custom-name') : edit ? $('date') : $('dismiss');
  focus.focus({ preventScroll: true });
  if (rename) focus.select();
}

function openNew(slot) {
  currentBooking = null;
  prepareNames();
  setTimes(slot);
  setDialog('create', 'Anyone with the booking link can see this name.');
}

function openBooking(booking) {
  currentBooking = booking;
  const { day, start, end } = snapshot(booking);
  const ownership = booking.mine ? '\nYour booking' : '';
  dialogBookingState = bookingState(booking);
  const stateLabel = bookingStateLabel[dialogBookingState];
  const state = stateLabel ? '\n' + stateLabel : '';
  setDialog('view', booking.name + '\n' + summary(day, start, end) + ownership + state);
}

function canChangeOpenBooking(expectedState) {
  if (bookingState(currentBooking) === expectedState) return true;
  openBooking(currentBooking);
  return false;
}

function canCreate() {
  return ready && renderedWeek === week && monday(defaultSlot().day) === week;
}

$('new').onclick = () => { if (!busy && canCreate()) openNew(defaultSlot()); };
$('edit').onclick = () => {
  if (!canChangeOpenBooking('upcoming')) return;
  const original = snapshot(currentBooking);
  setTimes(original);
  setDialog('edit', currentBooking.name + '\nCurrent time · ' + summary(original.day, original.start, original.end));
};
$('rename').onclick = () => {
  if (!canChangeOpenBooking('upcoming')) return;
  const slot = snapshot(currentBooking);
  $('custom-name').value = currentBooking.name;
  setDialog('rename', summary(slot.day, slot.start, slot.end));
};
$('cancel').onclick = () => {
  if (!canChangeOpenBooking('upcoming')) return;
  const slot = snapshot(currentBooking);
  setDialog('cancel', currentBooking.name + '\n' + summary(slot.day, slot.start, slot.end));
};
$('checkout').onclick = () => {
  if (!canChangeOpenBooking('in-progress')) return;
  const slot = snapshot(currentBooking);
  setDialog('checkout', currentBooking.name + '\n' + summary(slot.day, slot.start, slot.end) +
    '\nThe remaining time will become available.');
};
$('dismiss').onclick = () => {
  if ((dialogMode === 'cancel' || dialogMode === 'checkout') && !staleDialog) openBooking(currentBooking);
  else dialog.close();
};
dialog.addEventListener('cancel', event => { if (busy) event.preventDefault(); });

form.onsubmit = async event => {
  event.preventDefault();
  if (busy || staleDialog || dialogMode === 'view') return;

  const isCancel = dialogMode === 'cancel';
  const isCreate = dialogMode === 'create';
  const isRename = dialogMode === 'rename';
  const isCheckout = dialogMode === 'checkout';
  if (!isCreate && !canChangeOpenBooking(isCheckout ? 'in-progress' : 'upcoming')) return;
  const hasName = isCreate || isRename;
  const original = currentBooking && snapshot(currentBooking);
  const slot = isCancel || isRename || isCheckout ? original :
    { day: $('date').value, start: Number($('start').value), end: Number($('end').value) };
  const name = hasName ? ((isCreate && $('saved-name').value) || $('custom-name').value).trim().normalize('NFC') : '';
  const method = isCancel ? 'DELETE' : isCreate ? 'POST' : 'PATCH';
  const resultWeek = monday(slot.day);
  const payload = {
    ...slot,
    view: resultWeek,
    ...(!isCreate ? { id: currentBooking.id } : {}),
    ...(method === 'PATCH' ? { previous: { ...original, name: currentBooking.name } } : {}),
    ...(hasName ? { name } : {}),
    ...(isCheckout ? { action: 'check-out' } : {})
  };

  busy = true;
  $('submit').disabled = true;
  $('dismiss').disabled = true;
  const feedback = $('dialog-error');
  feedback.className = 'muted';
  feedback.textContent = {
    cancel: 'Cancelling booking…', create: 'Saving booking…', rename: 'Saving name…',
    edit: 'Rescheduling booking…', checkout: 'Checking out…'
  }[dialogMode];
  try {
    const result = await api(method, payload);
    if (hasName) rememberName(name);
    dialog.close();

    if (!isCancel && !isRename) {
      week = resultWeek;
      activeDay = slot.day;
    }
    const message = isCheckout ? 'Checked out early.'
      : result.unchanged ? 'No booking changes to save.'
      : isCancel ? 'Booking cancelled.' : isRename ? 'Booking name changed to ' + name + '.'
      : (isCreate ? 'Booking confirmed. ' : 'Booking rescheduled. ') + summary(slot.day, slot.start, slot.end);
    status(message);
    if (Array.isArray(result.schedule?.bookings)) {
      acceptWeek(resultWeek, result.schedule);
    } else {
      if (renderedWeek === resultWeek) {
        if (isCancel) displayWeek(renderedWeek, weekBookings.filter(booking => booking.id !== payload.id));
        if (isRename) displayWeek(renderedWeek, weekBookings.map(booking => booking.id === payload.id ? { ...booking, name } : booking));
      }
      await load(message);
    }
    if (!isCancel && !isRename && !isCheckout) {
      const scroll = days.querySelector('.timeline-scroll');
      if (scroll) {
        const grid = scroll.querySelector('.timeline-grid');
        jumpToMinute(Math.max(0, slot.start - 30));
        [...grid.querySelectorAll('.booking')].find(button => button.dataset.bookingId === result.id)
          ?.focus({ preventScroll: true });
      }
    }
  } catch (error) {
    if (error.code === 'overlap' && Array.isArray(error.schedule?.bookings)) {
      week = resultWeek;
      activeDay = slot.day;
      acceptWeek(resultWeek, error.schedule);
      jumpToMinute(Math.max(0, slot.start - 30));
    }
    if (['stale-booking', 'booking-locked', 'checkout-unavailable'].includes(error.code) &&
        Array.isArray(error.schedule?.bookings)) {
      week = monday(original.day);
      activeDay = original.day;
      acceptWeek(week, error.schedule);
      staleDialog = true;
      $('dismiss').textContent = 'Close';
      $('dismiss').focus();
    }
    feedback.className = 'error';
    feedback.textContent = error.message;
  } finally {
    busy = false;
    $('submit').disabled = staleDialog;
    $('dismiss').disabled = false;
    $('new').disabled = !canCreate();
  }
};

setLayout(horizontal);
load('', performance.getEntriesByType('navigation')[0]?.type === 'reload');
tickCurrentTime();
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) {
    showChangeCount();
    refreshCurrentTime();
    refreshBookingStates();
  }
});
