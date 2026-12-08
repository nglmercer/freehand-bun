# Changelog

## Unreleased

### Added

- OpenHands-style core tools: persistent interactive `terminal`, `file_editor`, `task_tracker` and structured `finish`.
- Durable append-only event log with per-event files and `--json`/`--jsonl` streaming.
- Parallel tool execution with resource locking.
- Automatic context condensation with model summarization and deterministic fallback.
- Project environment/instruction/skill context discovery with opt-out flags.
- Crash-safe persistence of tool calls before execution and resume-time pairing repair.
- User-only POSIX permissions for session state.
- Terminal and legacy bash output retention caps.
- CRLF preservation in the file editor.
- Documentation for configuration, architecture, security and releasing.
- MIT license and publication-readiness materials.

### Security

- Project instruction/skill symlinks escaping the repository boundary are ignored.
- Shell environment filtering removes common credential-like variables by default.
- Terminal initialization now avoids mistaking shell setup for command completion.

## 0.1.0

Initial local Bun implementation of the FreeHand-style headless runtime, including OpenAI Responses/Chat providers, editable transcripts, retries, HTTP 400 self-healing, crash resume and standalone binary builds.
