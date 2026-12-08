# Configuration reference

Configuration is stored in `session/config.json` by default, or in `$FREEHAND_SESSION/config.json` when `FREEHAND_SESSION` is set. The file is created on first run. Command-line tasks do not edit it.

## Provider settings

| Key | Default | Meaning |
|---|---:|---|
| `provider` | `kilo-free` | Provider implementation. Built-ins are `kilo-free`, `openai-responses` and `openai-chat`. |
| `model` | `kilo-auto/free` | Model identifier sent to the provider. |
| `api_base` | `https://ai-gateway.kilo.ai/api/v1` | Base URL without a trailing endpoint such as `/responses`. |
| `api_key_env` | `KILO_API_KEY` | Environment variable containing the bearer token. If empty or unset, no Authorization header is sent. |
| `auth` | `api_key` | Reserved provider authentication selector. |
| `stream` | `true` | Use streaming SSE responses when available. |
| `prompt_cache_key` | `true` | Send stable cache/session identifiers when supported. |
| `reasoning_effort` | `high` | Responses API reasoning effort. |
| `max_output_tokens` | `null` | Optional output token cap. |
| `parallel_tool_calls` | `true` | Allow multiple independent tool calls in one assistant response. |
| `keep_reasoning_items` | `true` | Preserve/re-send provider reasoning items when the provider supports them. |

## Runtime limits

| Key | Default | Meaning |
|---|---:|---|
| `workdir` | `.` | Working directory for terminal/bash commands. Relative to the process launch directory. |
| `bash_timeout_s` | `120` | Hard timeout for the hidden legacy `bash` compatibility tool. |
| `terminal_no_change_timeout_s` | `30` | Soft timeout when a terminal command produces no new output and no explicit timeout was supplied. |
| `terminal_max_sessions` | `4` | Maximum persistent shell sessions. |
| `terminal_max_output_bytes` | `16000000` | Maximum retained bytes per shell or legacy bash output file. Additional output is discarded and marked truncated. |
| `tool_output_max_chars` | `40000` | Maximum characters sent back to the model for one terminal result; the bounded output file may contain more. |
| `file_editor_max_chars` | `16000` | Maximum characters returned by one file editor view/edit response. |
| `max_turns` | `1000` | Maximum agent turns. |
| `max_cost_usd` | `null` | Optional cost stop. The free provider normally reports zero cost. |
| `context_window` | `null` | Optional model context window used as a condensation trigger. |

## Retry and stream settings

| Key | Default | Meaning |
|---|---:|---|
| `request_max_retries` | `4` | Retries for retryable pre-response HTTP/network failures. |
| `stream_max_retries` | `5` | Retries for interrupted or retryable streaming responses. |
| `stream_idle_timeout_ms` | `300000` | Abort a stream after this many milliseconds without data. |

## Context condensation

| Key | Default | Meaning |
|---|---:|---|
| `condenser_enabled` | `true` | Enable automatic context condensation. |
| `condenser_max_items` | `240` | Trigger when transcript item count exceeds this value. |
| `condenser_keep_first` | `2` | Number of initial transcript items preserved verbatim. |
| `condenser_max_tokens` | `null` | Optional token trigger; falls back to `context_window` when unset. |
| `condenser_max_chars` | `null` | Optional serialized transcript character trigger. |

The condenser first asks the configured model for a continuation summary. If summarization fails, it uses a deterministic extractive fallback. Tool-call/result pairing is preserved by choosing safe cut points.

## Project and user context

| Key | Default | Meaning |
|---|---:|---|
| `include_environment_context` | `true` | Include cwd, OS, shell, date and git root in the initial user message. |
| `load_project_instructions` | `true` | Load `AGENTS.md` or `CLAUDE.md` from the git root through the working directory. |
| `load_user_instructions` | `false` | Load `~/.freehand/AGENTS.md`. Disabled by default. |
| `load_project_skills` | `true` | List skills from `.agents/skills/*/SKILL.md` and `.freehand/skills/*/SKILL.md`. |
| `context_max_chars` | `40000` | Per-file context size cap. |

Instruction and skill symlinks that resolve outside the repository boundary are ignored. Command-line overrides:

- `--no-context`: disables all injected context.
- `--no-project-instructions`: disables project instructions only.
- `--no-project-skills`: disables project skill listing only.

## Shell environment policy

`shell_environment_policy` controls the environment passed to terminal/bash subprocesses. When it is `null`, the agent inherits the parent environment but removes variables matching common credential patterns (`KEY`, `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, `CREDENTIAL`, and `AUTH` as a complete segment).

Shape:

```json
{
  "inherit": "all",
  "ignore_default_excludes": false,
  "exclude": ["AWS_*"],
  "include_only": null,
  "set": {
    "CI": "true"
  }
}
```

Fields:

- `inherit`: `all`, `core`, or `none`.
- `ignore_default_excludes`: when `true`, credential-like variables are not automatically removed.
- `exclude`: glob patterns to remove.
- `include_only`: when an array is present, only matching variables are kept.
- `set`: values added after filtering.

`FREEHAND_SESSION` is always set for subprocesses.

## Example: OpenAI Responses provider

```json
{
  "provider": "openai-responses",
  "model": "gpt-5.2",
  "api_base": "https://api.openai.com/v1",
  "api_key_env": "OPENAI_API_KEY",
  "stream": true
}
```

## Example: OpenAI-compatible chat provider

```json
{
  "provider": "openai-chat",
  "model": "example-model",
  "api_base": "http://localhost:8000/v1",
  "api_key_env": "",
  "stream": true
}
```

Provider behavior is intentionally small and dependency-free. It is not a LiteLLM replacement; exotic provider-specific normalization may require changes in `src/providers.ts`.
