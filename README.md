# FreeHand-Bun

FreeHand-Bun is a small headless coding-agent runtime written in TypeScript for Bun. It compiles to one standalone binary per platform and runs an agent loop with persistent terminal sessions, precise file editing, task tracking, durable events, crash resume and automatic context condensation.

The default model route is anonymous Kilo Auto Free (`kilo-auto/free`), so a fresh user can run the binary without creating an account or configuring an API key.

## Features

- Single standalone Bun binary; no Node.js, Python or runtime package dependencies.
- OpenAI Responses API and OpenAI-compatible Chat Completions providers.
- Zero-configuration default provider: `kilo-auto/free` through Kilo AI Gateway.
- Persistent interactive terminal sessions:
  - working directory and shell variables persist;
  - soft timeouts;
  - polling with an empty command;
  - stdin and keys such as `C-c`, `C-d`, `C-z`, arrows and navigation keys;
  - independent commands can run in parallel shell sessions.
- OpenHands-style core tools: `terminal`, `file_editor`, `task_tracker` and `finish`.
- Parallel tool execution with resource locking.
- Durable append-only event log and optional JSONL event streaming.
- Editable `transcript.json` with validation, repair and last-known-good recovery.
- Crash/cancellation resume with unpaired tool-call repair.
- Automatic context condensation with model summary and deterministic fallback.
- Project context discovery from `AGENTS.md`/`CLAUDE.md` and project skills.
- User-only permissions for session state on POSIX systems.
- Output retention caps to prevent runaway commands from filling disk.

## Quick start

### Build from source

Requires [Bun](https://bun.sh/) 1.4 or newer.

```bash
git clone <this-repository>
cd freehand-bun
bun install
bun run build
./freehand "Create a small hello.py and verify that it runs"
```

No API key is required for the default anonymous free route.

To use a different session directory:

```bash
FREEHAND_SESSION=/tmp/my-agent-session ./freehand "Summarize this repository"
```

To resume the same session, run the binary again with the same `FREEHAND_SESSION` and no conflicting task argument:

```bash
FREEHAND_SESSION=/tmp/my-agent-session ./freehand
```

### Cross-platform binaries

```bash
bun run build:all
```

Outputs are written to `dist/`:

- `freehand-linux-x64`
- `freehand-darwin-arm64`
- `freehand-windows-x64.exe`

Linux is tested continuously in this repository. macOS and Windows binaries compile but their interactive terminal backends need real-platform verification before being treated as stable.

## Command-line usage

```text
freehand                 Run or resume the session in ./session
freehand <task>          Create session/task.md if needed, then run
```

Options:

```text
--json, --jsonl             Stream durable events as JSON lines
--no-context                Disable environment/project context injection
--no-project-instructions   Do not load AGENTS.md/CLAUDE.md
--no-project-skills         Do not list project skills
--help                      Show help
```

Examples:

```bash
./freehand --json "Inspect the current directory and report what kind of project this is"
./freehand --no-project-instructions "Finish with exactly OK"
```

## Privacy warning

Anonymous Kilo Auto Free may route prompts and model outputs through providers that log or use them. Do not submit personal, confidential or secret data when using the default route. The runtime prints this warning when `kilo-free` starts.

Project instructions, file contents included in the task context, shell output and tool results may be sent to the configured model provider. Review [docs/security.md](docs/security.md) before using this on sensitive code.

## Core tools exposed to the model

### `terminal`

Runs shell commands in persistent interactive terminal sessions. Shell state persists within a session. A timeout is soft: it returns control without killing the process. The model can poll, send input, send control keys or reset terminal state.

Output is normalized terminal text, not a perfect screen renderer. Complex full-screen TUIs may not render exactly like tmux capture.

### `file_editor`

Provides precise text-file operations:

- `view`
- `create`
- `str_replace`
- `insert`
- `undo_edit`

Paths must be absolute. Files larger than 10MB and binary files are rejected. CRLF line endings are preserved for edited CRLF files.

### `task_tracker`

Stores a persistent structured plan in session state. This is useful for non-trivial multi-step work.

### `finish`

Ends the run with a structured final message. A plain assistant response without tool calls also finishes the run, but `finish` is preferred.

## Session layout

A session directory contains:

```text
config.json                    Provider/model/runtime configuration
prompt.md                      Editable system prompt template
task.md                        Original task
transcript.json                Editable model context
log/result.md                  Final result
log/journal.jsonl              Harness journal
log/harness.log                Human-readable harness log
log/outputs/                   Tool output files
log/terminal/                  Persistent terminal logs/status
.state/meta.json               Run metrics and status
.state/transcript.last_good.json
.state/events.jsonl            Durable append-only event stream
.state/events/                 One JSON file per event
.state/tasks.json              task_tracker state
.state/file-editor-history/    undo history
```

`transcript.json` may be edited between or during turns. Invalid JSON is rejected with a harness note; API-rejected edits can be rolled back to the last accepted transcript. Tool-call/result pairing is repaired automatically after crashes.

## Configuration

The generated `config.json` defaults to:

```json
{
  "provider": "kilo-free",
  "model": "kilo-auto/free",
  "api_base": "https://ai-gateway.kilo.ai/api/v1",
  "api_key_env": "KILO_API_KEY"
}
```

`KILO_API_KEY` is optional. If present it is sent; if absent the anonymous free route is used.

OpenAI-compatible providers can be configured by changing `provider`, `model`, `api_base` and `api_key_env`. See [docs/configuration.md](docs/configuration.md) for the full configuration reference.

## Events

Use `--json` or `--jsonl` to emit durable events on stdout as JSON lines. Events are also stored in `.state/events.jsonl` and `.state/events/`.

Important event kinds include:

- `SystemPromptEvent`
- `MessageEvent`
- `ActionEvent`
- `ObservationEvent`
- `CondensationEvent`
- `AgentErrorEvent`
- `ConversationPausedEvent`
- `ConversationFinishedEvent`

## Development

```bash
bun install
bun run typecheck
bun test
bun run check
bun run build
bun run build:all
```

Current validation baseline: 32 offline tests, plus live anonymous-provider smoke suites. Tests use mock providers and must not call real model APIs except when explicitly run as separate live validation.

See [docs/architecture.md](docs/architecture.md) for implementation notes.

## Current limitations

- Windows and macOS binaries compile, but only Linux has been runtime-tested in this environment.
- The terminal renderer is normalized text, not a complete terminal-screen emulator.
- There is no sandbox, approval prompt or OpenHands-style security analyzer. The agent can execute arbitrary shell commands in its configured working directory.
- Browser use, MCP, subagents, cloud workspaces, web UI, TUI and Agent Canvas are intentionally out of scope.
- Persistent terminal processes cannot survive SIGKILL or abrupt host process death.
- Anonymous free routing is rate-limited and provider latency can be highly variable.

## Documentation

- [Configuration reference](docs/configuration.md)
- [Architecture](docs/architecture.md)
- [Security and privacy](docs/security.md)
- [Release process](docs/releasing.md)

## License

MIT. See [LICENSE](LICENSE).

## Model benchmark

Compare real coding models through the anonymous Kilo preset or your own
FreeLLMAPI instance. Benchmark runs are stored in SQLite with Drizzle and can
be exported as JSON for the separate Vue/Vite dashboard, which starts empty.
See the [benchmark guide](bench/README.md) for a two-model run, isolation
requirements, and scoring.
