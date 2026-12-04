# L105 Hood Booking

Lab members use the [weekly timeline](https://l105-hood-booking.vercel.app/timeline) to reserve the L105 tissue-culture hood. The calendar uses Hong Kong time. Select a free time or drag vertically to open the booking form. On a touchscreen, use **Drag to select** to select a longer range. Enter a booking name once to reuse it in that browser. Select an existing booking from the browser profile that created it to reschedule or cancel.

## Editing the site

- `public/timeline.html` contains the vertical weekly timeline.
- `public/index.html` contains the alternate list view. Both views share `public/booking.js` and `public/booking.css`.
- `api/bookings.js` handles shared reservations, conflict checks, rescheduling, and cancellation.
- `vercel.json` configures the production deployment. Vercel Blob stores live reservations separately from this repository.

Use a branch and open a pull request so the lab can review the change. Publishing a release is a separate step in the existing Vercel project. Use an isolated Blob store for preview writes.

The first successful mutation imports the legacy weekly files into one private schedule blob. This lets the API move a booking across weeks in one conditional write. Booking IDs and owner cookies continue to work. The weekly files remain as pre-upgrade snapshots. Direct production writes to one version of the API during the cutover. After cutover, rolling back to the old API would hide newer changes unless the current schedule is exported back to weekly files first.

## Checking a change

With Node.js 24 and pnpm installed, run:

```sh
pnpm install --frozen-lockfile
node --experimental-test-module-mocks .check-bookings.mjs
```

The check uses in-memory storage and exercises legacy migration, names, owner-only changes, and conflicts during concurrent reservations and cross-week moves.
