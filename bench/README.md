# FreeHand model benchmark

Compare model deployments through the same FreeHand coding harness. This is not a
comparison of JavaScript runtimes or a clone of the Artificial Analysis index.

## First run: real free models, no account

The benchmark needs Bun 1.4+, Git, curl, and Linux with bubblewrap (including
unprivileged user and network namespaces) and `prlimit` (util-linux).
It fails closed without isolation. The Vue dashboard works on any
Vite-supported OS and **starts empty** until a live report is available.

```sh
bun install --frozen-lockfile
bun run bench -- --mode live --allow-live --kilo-free \
  --tasks stable-unique --repeats 1 --timeout-ms 150000
npm ci --prefix bench/dashboard
npm run build --prefix bench/dashboard
bun run bench:serve
```

`--kilo-free` rechecks [Kilo's live catalog](https://ai-gateway.kilo.ai/api/v1/models)
before inference, sends no API key, and rejects model aliases, unlisted or
paid offers, or targets without tool support. The two default targets are
Muse Ember 1.1 (Meta) and Nemotron 3.5 Super VL (Nvidia). Availability can
change. To select other offers, pass `--models` with explicit `:free` model IDs
and their serving providers. Only responses with matching stream model/provider
identity are ranked. View the [anonymous access rules](https://kilo.ai/docs/gateway/authentication)
before running; use public task fixtures, not confidential code.

OpenCode's free chat models are [restricted to its own client](https://opencode.ai/docs/zen/).
[Cline's API](https://github.com/cline/cline/blob/main/docs/api/authentication.mdx)
requires a token, including for free offers. Neither is used by the
anonymous benchmark preset.

Open `http://127.0.0.1:4173`. The loopback-only Bun server reads the latest
exportable live report directly from SQLite. No report yields a 404 JSON endpoint
and the Vue app shows an empty state. Or import a live `leaderboard.json` locally. For static hosting, use `bun run bench:db -- export --out bench/dashboard/public/leaderboard.json` before
`npm run build --prefix bench/dashboard` and serve `bench/dashboard/dist`.
If there is no live report, the site shows no charts or invented scores.
The site never talks to the proxy, and file import makes no network request.

## Test the real proxy, without real inference

```sh
cargo build --locked --manifest-path bench/proxy-fixture/Cargo.toml
FREEHAND_PROXY_FIXTURE="$PWD/bench/proxy-fixture/target/debug/freehand-benchmark-proxy" \
  bun run bench -- --mode proxy-mock --repeats 1 --out bench/results/proxy-test
```

This starts a pinned [Rust test fixture](proxy-fixture/README.md) with a
disposable SQLite database. It creates a temporary inference key, uses a local
scripted upstream, and confirms the real proxy serves authenticated SSE and
tool calls through the runner. These exports are test-only; the dashboard refuses them. The fixture
does not add native dependencies to the normal FreeHand binary or dashboard.

## Rank deployments through your FreeLLMAPI instance

1. Configure [FreeLLMAPI](https://github.com/nglmercer/freellmapiV2) with the exact
   deployments you want to test. Use models with verified tool support and create an inference API key. Set it as `FREELLMAPI_API_KEY` in
   the runner's environment; do not put it in JSON or pass it as a command flag.
2. Copy [the example targets](fixtures/targets.example.json) and fill in exact
   IDs from `/v1/models`. The expected `provider` is the proxy's platform ID
   (for example `custom:1` for a custom provider). Do not use a routing alias
   such as `auto`. The runner pins the pair when `/v1/models` advertises
   `provider_selection`. An older proxy can only be used for globally unique
   model IDs, with the expected provider declared and confirmed in the reply.
3. Optionally copy [the rate-card example](fixtures/rates.example.json).
   Replace every sample value with the rate for the **actual** serving model
   and platform. Rates are USD per million tokens. Record the provider's
   effective date and pricing source.
4. Probe a selected provider/model first. This sends one short request, does
   not run the agent, and does not write to the benchmark database. Add
   `--tools --stream` to check streamed function calling, as used by the harness. Live checks can spend credits,
   even when they fail; only choose an offer whose terms you accept.

```sh
bun run bench:probe -- --base-url http://127.0.0.1:3001/v1 \
  --provider openrouter --model vendor/model-id:free --allow-live --tools --stream
```

The JSON tells you if the deployment is missing, the proxy cannot select it,
credentials failed, quota was exhausted, or the upstream API rejected it.
After a verified probe, start with one benchmark task:

```sh
bun run bench -- --mode live --allow-live \
  --base-url http://127.0.0.1:3001/v1 --models targets.json --rates rates.json \
  --tasks stable-unique --repeats 1 --out bench/results/live-smoke
```

A smoke run is not a general model ranking. For broader scores, rerun under
the same settings and cover the full suite. For anonymous Kilo, mind its
documented 200 requests per hour per IP: 2 models × 12 tasks × 3 repeats can
use up to 1,152 requests at the default cap. Keep early runs small.
The runner records the harness commit, suite version/digest and budgets.
It runs serially and rotates model ordering across the task/repeat matrix.
Default budgets: 90 seconds, 12 turns, 16 inference requests, and 2,048 output
tokens per request. See `bun run bench -- --help` to override them; compare runs
only when suite, harness build, and settings match. Where available, keep
provider-side reasoning and temperature settings fixed and record the deployment.

## Scoring and export

- **Quality** is passed attempts divided by scored attempts. The grader runs
  hidden inputs in a separate read-only workspace after the agent exits. Success
  requires all checks; a zero exit code alone does not pass. An agent deadline
  does not skip verification of the final workspace. An upstream stall at the
  deadline does not count against model quality. Infrastructure failures
  and wrong/unconfirmed routes stay in JSONL and make that model unranked for the
  matrix. They are not silently counted as passes or model failures.
- **Routing** requires every successful chat response to match
  `x-routed-via: <provider>/<model>` and show no `x-fallback-attempts`.
  For Kilo direct, identity comes from the model and serving provider reported
  in SSE. Requests are sent with explicit model IDs. Never rank data based only on the
  requested model or the display name.
- **Time** uses wall-clock median and p90 from agent start to exit, tool calls
  included. Verification time is separate. First-output latency begins at each
  gateway request and includes tool, reasoning, refusal, or text deltas.
- **Price** uses upstream-reported counters across all chargeable model calls,
  not FreeLLMAPI's synthesized trailing estimate. Cache-hit and cache-write
  rates are applied separately when present. When the upstream reports totals
  but the proxy strips cache details, the default estimate is unknown. Set
  `"cachePolicy": "uncached-list"` in a rate entry to opt into list-price
  estimates using all input at the uncached rate; exports label that basis.
  Missing counts or rates produce
  `null`; aggregation never fills missing cost with zeros. Cost per solved task
  divides the total across successful and failed scored attempts by the number
  solved. These are estimates, not billing records. In the anonymous Kilo
  preset, verified free-offer rates are zero; missing usage remains unknown.
- **Isolation**: Agent processes execute in a fresh filesystem/PID/network
  namespace with a single allowlisted HTTP relay over a Unix socket. No host
  home, checkout, environment credentials, or hidden test data is mounted into
  the agent environment. The relay pins the destination and applies request
  and response limits. Evaluate only coding fixtures you intend to send to the
  configured provider. Bubblewrap is not a substitute for a dedicated disposable
  runner when executing fully untrusted workloads at scale.
- **Storage**: [Drizzle ORM](https://orm.drizzle.team/docs/get-started/bun-sqlite-new)
  on `bun:sqlite` saves run status and every attempt, then stores the generated
  report. Default: `bench/results/benchmark.sqlite`; override with `--db PATH`.
  `bun run bench:db -- list` shows history. `bench:db -- export --run <id>`
  re-exports a chosen measured run; no ID selects the most recent exportable
  live run. Test and interrupted runs cannot be published with this command.
- **Outputs**: `attempts.jsonl` has one schema-versioned record per attempt
  with verdict, per-request measurements, token attribution, and cost.
  `leaderboard.json` contains only the aggregated report and metadata. Both omit
  API keys, raw prompts, transcripts, tool output, and provider error bodies.
  Interrupted runs retain completed JSONL rows. Use a fresh output directory for
  each comparison. Review the model labels before sharing public reports.

The initial suite is a practical baseline, not a general intelligence score.
It intentionally starts with dependency-free JS bug fixes, data transforms and
CLI behavior so all models see the same reproducible tasks.

## Compare harness profiles

Use `--profile standard` (default) and `--profile bash-only` on the same
model, task selection, and budgets, in separate runs. Each export identifies
the profile and scoring version. See the [harness audit](HARNESS-AUDIT.md)
for the differences from Microsoft FreeHand and how to read upstream failures.
