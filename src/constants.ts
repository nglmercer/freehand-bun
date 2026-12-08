import path from "node:path";
import type { JsonObject } from "./types";

export const DEFAULT_CONFIG: JsonObject = {
  model: "kilo-auto/free",
  api_base: "https://ai-gateway.kilo.ai/api/v1",
  provider: "kilo-free",
  api_key_env: "KILO_API_KEY",
  auth: "api_key",
  stream: true,
  prompt_cache_key: true,
  reasoning_effort: "high",
  max_output_tokens: null,
  parallel_tool_calls: true,
  keep_reasoning_items: true,
  workdir: ".",
  bash_timeout_s: 120,
  terminal_no_change_timeout_s: 30,
  terminal_max_sessions: 4,
  terminal_max_output_bytes: 16000000,
  tool_output_max_chars: 40000,
  file_editor_max_chars: 16000,
  status_line: true,
  max_turns: 1000,
  max_cost_usd: null,
  context_window: null,
  shell_environment_policy: null,
  request_max_retries: 4,
  stream_max_retries: 5,
  stream_idle_timeout_ms: 300000,
  condenser_enabled: true,
  condenser_max_items: 240,
  condenser_keep_first: 2,
  condenser_max_tokens: null,
  condenser_max_chars: null,
  include_environment_context: true,
  load_project_instructions: true,
  load_user_instructions: false,
  load_project_skills: true,
  context_max_chars: 40000,
};

export const DEFAULT_PROMPT = `You are a coding agent running in a small persistent runtime. Each turn sends
this conversation to you, executes the tools you call, and appends their
results. You decide how to approach the task and how to manage your context.
Complete the task efficiently, accurately and safely.

Tools:
- terminal: run shell commands in persistent interactive terminal sessions.
  Working directory and shell state persist. A timeout is soft: use an empty
  command to poll, is_input=true to send input, and special keys such as C-c.
- file_editor: inspect, create and edit text files using absolute paths.
  Prefer it for precise file edits instead of shell here-documents.
- task_tracker: maintain a persistent structured plan for non-trivial work.
- finish: end the task with a clear final summary. Replying without a tool
  also finishes the task, but finish is preferred when work is complete.

Your editable context is stored in {transcript_path}. The runtime writes it
after every turn. You can edit it to remove, shorten or reorganize anything;
if the file changes, your version is what gets sent next, subject to repair
and provider validation. Good context management reduces overhead and keeps
you focused. To view an image, add it as {image_part} to {transcript_path};
you will see it on the next turn.

The runtime also maintains a durable append-only event log and may condense
older context automatically when it grows too large. After each turn it
appends one line with the turn number, context size, tokens, cost and elapsed
time. When the task is done, call finish or reply without calling a tool.
`;

export const NON_RETRYABLE_CODES = new Set([
  "insufficient_quota",
  "quota_exceeded",
  "usage_limit_reached",
  "invalid_api_key",
  "authentication_error",
  "permission_error",
  "invalid_request_error",
  "context_length_exceeded",
  "model_not_found",
  "content_policy_violation",
]);

export const sessionRoot = path.resolve(process.env.FREEHAND_SESSION || "./session");
export const promptPath = path.join(sessionRoot, "prompt.md");
export const configPath = path.join(sessionRoot, "config.json");
export const taskPath = path.join(sessionRoot, "task.md");
export const transcriptPath = path.join(sessionRoot, "transcript.json");
export const logDir = path.join(sessionRoot, "log");
export const journalPath = path.join(logDir, "journal.jsonl");
export const harnessLogPath = path.join(logDir, "harness.log");
export const outputsDir = path.join(logDir, "outputs");
export const resultPath = path.join(logDir, "result.md");
export const stateDir = path.join(sessionRoot, ".state");
export const metaPath = path.join(stateDir, "meta.json");
export const lastGoodPath = path.join(stateDir, "transcript.last_good.json");
export const lastErrorPath = path.join(stateDir, "last_error.txt");
export const eventsDir = path.join(stateDir, "events");
export const eventsJsonlPath = path.join(stateDir, "events.jsonl");
export const terminalDir = path.join(logDir, "terminal");
export const taskTrackerPath = path.join(stateDir, "tasks.json");
export const fileEditorHistoryDir = path.join(stateDir, "file-editor-history");
