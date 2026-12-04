# L105 Hood Booking

Lab members use the [weekly timetable](https://l105-hood-booking.vercel.app/timetable) to reserve the L105 tissue-culture hood. The calendar uses Hong Kong time. Select a free time or drag vertically to open the booking form. On a touchscreen, use **Drag to select** to select a longer range. Enter a booking name once to reuse it in that browser. Select **Now** to jump to the current Hong Kong time. Anyone with the timetable link can select a booking to change the name, reschedule, or cancel.

## Editing the site

- `public/timetable.html` contains the vertical weekly timetable. The former `/timeline` URL redirects to `/timetable`.
- `public/index.html` contains the alternate list view. Both views share `public/booking.js` and `public/booking.css`.
- `api/bookings.js` handles shared reservations, conflict checks, rescheduling, and cancellation.
- `vercel.json` configures the production deployment. Vercel Blob stores live reservations separately from this repository.

To publish an update, merge your change into `main`. Vercel builds that branch and updates the [official lab calendar](https://l105-hood-booking.vercel.app/timetable) when the production deployment succeeds. You can follow the Vercel status on the GitHub commit. Alex can submit a pull request for automatic approval and merging. Keep preview booking writes in an isolated Blob store.

The first successful mutation imports the legacy weekly files into one private schedule blob. This lets the API move a booking across weeks in one conditional write. Booking IDs and owner cookies continue to work. The weekly files remain as pre-upgrade snapshots. Direct production writes to one version of the API during the cutover. After cutover, rolling back to the old API would hide newer changes unless the current schedule is exported back to weekly files first.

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

The API checks cover public editing, booking attribution, legacy bookings, concurrent updates, storage errors, and cancellation against the real Blob SDK with simulated HTTP responses. The browser checks use an isolated HTTPS fixture to exercise dragging, touch selection, names, rescheduling, and cancellation in Chromium and WebKit. They also check that a malformed response cannot report a false cancellation and that a successful cancellation stays visible if the calendar refresh fails.
