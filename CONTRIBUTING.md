# Contributing

## Development setup

```bash
bun install
bun run typecheck
bun test
bun run check
```

## Rules for runtime changes

- Keep runtime npm dependencies empty. The binary must remain self-contained except for operating-system facilities.
- Add or update offline tests for behavior changes.
- Do not call real model APIs from the normal test suite.
- Do not commit session directories, transcripts, logs, binaries or credentials.
- Preserve transcript/tool-call pairing and crash-resume behavior.
- Treat changes to the system prompt, tool schemas or initial context as model-visible behavior changes and call them out explicitly.
- Keep the production agent headless. The separate benchmark dashboard is a static report viewer; keep its dependencies out of the runtime.

## Validation before submitting changes

```bash
bun run typecheck
bun test
bun run check
bun run build:all
```

If a change affects terminal behavior, run the focused terminal tests first:

```bash
bun test --preload ./test/setup.ts test/core_parity.test.ts -t terminal
```

Live provider validation is optional and should use disposable sessions outside the repository. Never commit live transcripts because they may contain project content or sensitive data.
