# FreeHand model benchmark

Compare model deployments through the same FreeHand coding harness. This is not a
comparison of JavaScript runtimes or a clone of the Artificial Analysis index.

## Try the offline demo

The runner needs Bun 1.4+, Git, and Linux with bubblewrap (`bwrap`, including
unprivileged user and network namespaces) and `prlimit` (util-linux). It fails
closed if isolation is unavailable. The dashboard can run on any Vite-supported
OS. No provider account is required for either mock mode.

```sh
bun install --frozen-lockfile
bun run bench -- --mode mock --out bench/results/demo
npm ci --prefix bench/dashboard
npm run dev --prefix bench/dashboard
```

Open the Vite URL and import `bench/results/demo/leaderboard.json`. For a static
deployment, copy that file to `bench/dashboard/public/leaderboard.json` **before**
running `npm run build --prefix bench/dashboard`; serve `bench/dashboard/dist`.
Without an export, the dashboard displays labeled synthetic data. It never talks
to FreeHand or the proxy, and importing a report makes no network request.

## Test the real proxy, without real inference

```sh
cargo build --locked --manifest-path bench/proxy-fixture/Cargo.toml
FREEHAND_PROXY_FIXTURE="$PWD/bench/proxy-fixture/target/debug/freehand-benchmark-proxy" \
  bun run bench -- --mode proxy-mock --repeats 1 --out bench/results/proxy-test
```

This starts a pinned [Rust test fixture](proxy-fixture/README.md) with a
disposable SQLite database. It creates a temporary inference key, uses a local
scripted upstream, and confirms the real proxy serves authenticated SSE and
tool calls through the runner. The export stays labeled as a demo. The fixture
does not add native dependencies to the normal FreeHand binary or dashboard.

## Rank real model deployments

1. Configure [FreeLLMAPI](https://github.com/nglmercer/freellmapiV2) with one
   enabled deployment per requested model ID. Use models with verified tool
   support and create an inference API key. Set it as `FREELLMAPI_API_KEY` in
   the runner's environment; do not put it in JSON or pass it as a command flag.
2. Copy [the example targets](fixtures/targets.example.json) and fill in exact
   IDs from `/v1/models`. The expected `provider` is the proxy's platform ID
   (for example `custom:1` for a custom provider). Do not use a routing alias
   such as `auto`, or allow multiple providers for the same requested ID.
3. Optionally copy [the rate-card example](fixtures/rates.example.json).
   Replace every sample value with the rate for the **actual** serving model
   and platform. Rates are USD per million tokens. Record the provider's
   effective date and pricing source.
4. Start with one task for a real smoke check. Live mode can spend API credits,
   even for runs that fail, so explicitly opt in.

```sh
bun run bench -- --mode live --allow-live \
  --base-url http://127.0.0.1:3001/v1 --models targets.json --rates rates.json \
  --tasks stable-unique --repeats 1 --out bench/results/live-smoke
```

For comparable scores, rerun with all 12 tasks and the default three repeats.
The runner records the harness commit, suite version/digest and budgets.
It runs serially and rotates model ordering across the task/repeat matrix.
Default budgets: 90 seconds, 12 turns, 16 inference requests, and 2,048 output
tokens per request. See `bun run bench -- --help` to override them; compare runs
only when suite, harness build, and settings match. Where available, keep
provider-side reasoning and temperature settings fixed and record the deployment.

## Scoring and export

- **Quality** is passed attempts divided by scored attempts. The grader runs
  hidden inputs in a separate read-only workspace after the agent exits. Success
  requires all checks; a zero exit code alone does not pass. A verified-route
  timeout counts as failure without running the verifier. Infrastructure failures
  and wrong/unconfirmed routes stay in JSONL and make that model unranked for the
  matrix. They are not silently counted as passes or model failures.
- **Routing** requires every successful chat response to match
  `x-routed-via: <provider>/<model>` and show no `x-fallback-attempts`.
  Requests are sent with explicit model IDs. Never rank data based only on the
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
  solved. These are estimates, not billing records. Demo prices are synthetic.
- **Isolation**: Agent processes execute in a fresh filesystem/PID/network
  namespace with a single allowlisted HTTP relay over a Unix socket. No host
  home, checkout, environment credentials, or hidden test data is mounted into
  the agent environment. The relay pins the destination and applies request
  and response limits. Evaluate only coding fixtures you intend to send to the
  configured provider. Bubblewrap is not a substitute for a dedicated disposable
  runner when executing fully untrusted workloads at scale.
- **Outputs**: `attempts.jsonl` has one schema-versioned record per attempt
  with verdict, per-request measurements, token attribution, and cost.
  `leaderboard.json` contains only the aggregated report and metadata. Both omit
  API keys, raw prompts, transcripts, tool output, and provider error bodies.
  Interrupted runs retain completed JSONL rows. Use a fresh output directory for
  each comparison. Review the model labels before sharing public reports.

The initial suite is a practical baseline, not a general intelligence score.
It intentionally starts with dependency-free JS bug fixes, data transforms and
CLI behavior so all models see the same reproducible tasks.
