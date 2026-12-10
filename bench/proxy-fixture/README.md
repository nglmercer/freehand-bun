# Local proxy fixture

This executable is only needed for the local-proxy smoke benchmark. It embeds
FreeLLMAPI at an immutable Git revision and provisions one loopback instance per
process. The normal benchmark runner and agent do not depend on Rust or N-API.

Build and test the fixture from the repo root:

```sh
cargo test --locked --manifest-path bench/proxy-fixture/Cargo.toml
cargo build --locked --manifest-path bench/proxy-fixture/Cargo.toml
```

The smoke test starts its own mock; no API account, model download, or external
inference service is needed. Cargo needs its dependencies available on first
build. Linux builds need a C toolchain, pkg-config, and OpenSSL headers.

For direct integration, start a caller-owned mock at a numeric IPv4 loopback
address, then spawn:

```sh
bench/proxy-fixture/target/debug/freehand-benchmark-proxy http://127.0.0.1:18001/v1 mock/model
```

Pass one or more unique, explicit model IDs (not `auto`). Keep the child's
stdin pipe open while using it. Read its single JSON line containing `baseUrl`,
`apiKey`, `provider`, and `routes`, which maps each model ID to its expected
`x-routed-via` value. Send the ephemeral key only to that local proxy and never
include it in reports. EOF requests a graceful stop and removes the temporary
SQLite directory. A force-killed process may leave temporary files behind.

Only the supplied mock is registered, with a dummy upstream credential. The
fixture records tool-call support for those exact custom model rows in its own
database because the pinned custom-model API cannot set this metadata. The
proxy runs without background tasks or a dashboard and ignores system proxy and
production-secret environment variables. Do not expose the fixture port or use
it against an external model. It tests the HTTP and authentication paths, not
real-world model quality. The pinned proxy can synthesize a final usage record
for SSE; these fixture records are not a source for billing.
