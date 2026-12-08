# Architecture

FreeHand-Bun is intentionally small: a Bun/TypeScript runtime with no runtime npm dependencies. It compiles with `bun build --compile` into standalone binaries.

## Agent loop

The core loop in `src/loop.ts` is:

1. Load configuration, prompt, task and existing session state.
2. Send the editable transcript to the configured provider.
3. Parse assistant text and tool calls.
4. Persist assistant tool calls before executing them.
5. Execute independent tools in parallel; serialize calls that share a resource.
6. Append tool results in the original call order.
7. Append usage/status metadata and write the transcript atomically.
8. Finish when the model calls `finish` or returns no tool calls.
9. Condense context when configured limits are reached.

Persisting tool calls before execution is deliberate: if the process dies during a tool, the next resume sees the unpaired call and inserts a synthetic error result instead of silently losing the action.

## Main modules

| Module | Responsibility |
|---|---|
| `src/agent.ts` | CLI entrypoint, signal cancellation, fatal error handling. |
| `src/session.ts` | Configuration loading, initial task/context, resume initialization. |
| `src/model.ts` | Model request retry layers and HTTP 400 transcript self-healing. |
| `src/providers.ts` | Responses/Chat request and streaming digest formats. |
| `src/loop.ts` | Turn loop, tool orchestration, finish/error states. |
| `src/executor.ts` | Parallel tool execution and resource locking. |
| `src/terminal.ts` | Persistent interactive shell sessions. |
| `src/file_editor.ts` | Text file viewing/editing and undo history. |
| `src/task_tracker.ts` | Persistent structured plan. |
| `src/condenser.ts` | Automatic context condensation. |
| `src/events.ts` | Durable append-only event log and JSONL streaming. |
| `src/context.ts` | Environment, project instructions and skill discovery. |
| `src/transcript.ts` | Editable transcript adoption, usage accounting and pairing repair. |
| `src/storage.ts` | Atomic writes, journals, permissions and metadata. |
| `src/env.ts` | Shell environment filtering. |

## Terminal implementation

The preferred POSIX backend uses the system `script` command to allocate a pseudo-terminal around bash. If `script` is unavailable, it falls back to pipe-connected bash/sh. Windows uses a `cmd.exe` backend that is compile-ready but not yet runtime-verified.

Terminal completion is detected with a bash `PROMPT_COMMAND` hook that writes monotonically increasing status records to a separate status file. Initialization waits for two hook records before accepting commands; this prevents initialization itself from being mistaken for command completion.

Terminal output is byte-retained up to `terminal_max_output_bytes`. The tool response is separately truncated to `tool_output_max_chars`. Retention caps are a hardening measure against runaway output such as `yes`.

Important semantics:

- timeout is soft and does not kill the process;
- an empty command polls new output;
- `is_input=true` writes stdin or special control keys;
- output is incremental after the first observation;
- cwd is tracked through the prompt hook;
- output is normalized text, not a full terminal-screen emulation.

## Parallel execution and resource locking

`src/executor.ts` runs independent tool calls concurrently when `parallel_tool_calls` is enabled. Resource locks serialize:

- edits to the same file path;
- task tracker updates;
- terminal control operations such as polling/input.

Independent terminal commands may use separate persistent shell sessions up to `terminal_max_sessions`.

## Event log

Events are append-only and have monotonically increasing sequence numbers. They are written both to `.state/events.jsonl` and `.state/events/<seq>.json`. Sequence recovery scans both forms so a crash between writes cannot intentionally reuse a sequence number.

`--json`/`--jsonl` prints events to stdout and suppresses human progress logs there.

The transcript remains the canonical model context. The event log is an observability/durability record, not a complete event-sourced reconstruction of every in-memory structure.

## Transcript and self-healing

`transcript.json` is user-editable. The runtime tracks a SHA of the last write. If it changes, valid edits are adopted while newer in-memory tail items are preserved. Invalid JSON is rejected and reported to the model.

HTTP 400 handling can attempt targeted repairs:

- remove rejected reasoning items;
- remove/replace rejected image parts;
- insert missing tool outputs for unpaired calls;
- restore the last accepted transcript after a rejected user edit;
- omit unsupported chat `stream_options`.

Context-overflow responses trigger automatic condensation when possible.

## Context condensation

The condenser preserves the first configured items verbatim, selects a safe cut point that does not split tool-call/result pairs, summarizes forgotten middle items and inserts a harness summary before the retained tail.

It asks the configured model for a dense continuation summary. If the summary call fails, deterministic extraction is used so the agent can continue without depending on summarizer availability.

## Project context

At session creation, `src/context.ts` can include:

- cwd, OS, shell, date and git repository root;
- project instructions from `AGENTS.md`/`CLAUDE.md` along the git-root-to-cwd chain;
- skill names/descriptions from `.agents/skills` and `.freehand/skills`.

Symlinks escaping the repository boundary are ignored. This reduces accidental secret inclusion but does not make project instructions safe by itself; see the security document.

## Filesystem and permission model

Session state writes use atomic temporary-file-plus-rename operations. On POSIX systems, session directories are chmod `0700` and session files are chmod `0600`. File-editor writes outside the session preserve existing file modes.

The runtime is not a sandbox. Terminal commands execute with the same user permissions as the agent process, subject only to environment filtering.

## Dependency policy

Runtime dependencies are deliberately empty in `package.json`. TypeScript and Bun types are development-only. System facilities currently used by the terminal are the operating-system shell and, when available, the POSIX `script` command; they are not npm dependencies.
