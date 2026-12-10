# Vue benchmark dashboard

The dashboard is a separate, static Vite app. FreeHand’s compiled runtime does
not depend on Vue, Vite or a browser.

```sh
npm ci
npm run dev
```

Click **Import JSON** to open a `leaderboard.json` from a live benchmark run.
The file stays in your browser. There is no upload, backend, token or account.
The dashboard does not display mock or proxy-mock reports and shows an empty
state until there are real attempts.

To serve one report by default, copy that export to
`public/leaderboard.json` **before** building. The dashboard fetches it from
the same directory as the app. Only bundle a live report you intend visitors
to see; the exported JSON becomes a
public file on the static host. Local and published data use the same schema.

```sh
npm run build
npm run preview
```

The production build is in `dist/`. Deploy that directory to a static web
server without a server-side runtime. The chart views compare success rate,
median wall time and estimated cost independently; the tables add p90, cost
per solved task, usage and task-level counts. Live rows marked unranked are
visible in the table but are excluded from the comparative charts.

Browser validation:

```sh
npx playwright install chromium
npm run build
npm test
```

The Chromium tests cover the static export and empty state, filtering, sorting,
client-side import, invalid data, desktop and mobile layout and axe checks.
Desktop and mobile screenshots are written to the accessibility test’s
directory in `test-results/`.
