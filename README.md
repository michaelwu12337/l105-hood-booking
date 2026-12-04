# L105 Hood Booking

Lab members use the [weekly timeline](https://l105-hood-booking.vercel.app/timeline) to reserve the L105 tissue-culture hood. The calendar uses Hong Kong time.

## Editing the site

- `public/timeline.html` contains the weekly timeline, including its styles and browser-side booking controls.
- `public/index.html` contains the alternate calendar view.
- `api/bookings.js` handles shared reservations, conflict checks, and cancellation.
- `vercel.json` configures the production deployment. Vercel Blob stores live reservations separately from this repository.

Use a branch and open a pull request so the lab can review the change. Publishing a release is a separate step in the existing Vercel project.

## Checking a change

With Node.js 24 and pnpm installed, run:

```sh
pnpm install --frozen-lockfile
node --experimental-test-module-mocks .check-bookings.mjs
```

The check uses in-memory bookings and exercises concurrent reservations and owner-only cancellation.
