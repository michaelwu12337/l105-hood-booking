# L105 Hood Booking

Lab members use the [weekly timetable](https://l105-hood-booking.vercel.app/timetable) to reserve the L105 tissue-culture hood. The calendar uses Hong Kong time. Select a free time or drag along the time axis to open the booking form. On a touchscreen, use **Drag to select** to select a longer range. Enter a booking name once to reuse it in that browser. Select **Now** to jump to the current Hong Kong time. Anyone with the timetable link can rename, reschedule or cancel an upcoming booking. Bookings lock at their Hong Kong start time. Use **Check out early** on an in-progress booking to record an early finish and release the remaining time. The finish is rounded up to the next minute, and new bookings can begin at the next available 15-minute boundary. Completed bookings appear in gray and remain available to view.

Choose **Subscribe to my bookings** in the timetable, select the name you book under, and click **Get calendar link**. The link includes only bookings under that name made in the current browser profile. Apple Calendar opens the subscription directly. In Google Calendar on a computer, copy the link into **From URL**. Keep the link private. Apps refresh the calendar on their own schedule. If you already subscribed with the original link, remove that subscription and add a new one for your booking name.

The timetable loads when opened, when you select a different week, or when you choose **Refresh**. Saving a change updates the timetable immediately. If two people try to book the same time, the first successful save reserves it. The other person sees a message and the updated timetable while their booking form stays open.

Below the timetable, **Weekly change history** shows cancellations, reschedules and early checkouts for the displayed week. A move between weeks appears in both weeks. History begins when this feature is deployed. **Scheduled hood time** totals active reservations by booking name for the same week.

The shared **booking actions this week** counter shows saved creations, reschedules, cancellations, name changes and early checkouts, plus explicit refreshes. The **Refresh** button and a browser reload each count once. Opening the page normally, switching weeks and rejected submissions leave the total unchanged. The count resets each Monday at 00:00 Hong Kong time. Each recorded refresh adds one Blob write to the booking API request. Account-wide usage is available in the Vercel Usage dashboard.

## Editing the site

- `public/timetable.html` serves both layouts. The root URL opens Horizontal and `/timetable` opens Vertical. Switching preserves the displayed week and updates the URL. The former `/timeline` URL redirects to `/timetable`. Blue, Clay and Dusk are browser-local colour preferences.
- `api/bookings.js` handles shared reservations, conflict checks, rescheduling, and cancellation.
- `vercel.json` configures the production deployment. Vercel Blob stores live reservations separately from this repository.

To publish an update, merge your change into `main`. Vercel builds that branch and updates the [official lab calendar](https://l105-hood-booking.vercel.app/timetable) when the production deployment succeeds. You can follow the Vercel status on the GitHub commit. Alex can submit a pull request for automatic approval and merging. Keep preview booking writes in an isolated Blob store.

The first write to the shared schedule imports the legacy weekly files into one private schedule blob. This lets the API move a booking across weeks in one conditional write. Booking IDs and owner cookies continue to work. The weekly files remain as pre-upgrade snapshots. Direct production writes to one version of the API during the cutover. After cutover, rolling back to the old API would hide newer changes unless the current schedule is exported back to weekly files first.

## Release checklist

1. Run the API and browser checks with Node.js 24, pnpm, and OpenSSL available.
2. Test Preview with a separate private Blob store. Make a sample booking, reload to confirm it persisted, reschedule it across a week boundary, and cancel it from a second browser. Verify that the freed slot can be booked again.
3. Once Vercel reports success for the production commit, open both calendar views, check that the latest build is served, and verify that the calendar loads the shared schedule. Use test bookings for any write checks.

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm exec playwright install chromium webkit
pnpm test:browser
```

The API checks cover public editing, booking attribution, legacy bookings, concurrent updates, storage errors, and cancellation against the real Blob SDK with simulated HTTP responses. The browser checks use an isolated HTTPS fixture to exercise dragging, touch selection, names, rescheduling, and cancellation in Chromium and WebKit. They also check the shared saved-change count, weekly history and totals, recovery after an explicit refresh, and stale or malformed responses.
