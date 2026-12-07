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
  tool_output_max_chars: 40000,
  status_line: true,
  max_turns: 1000,
  max_cost_usd: null,
  context_window: null,
  shell_environment_policy: null,
  request_max_retries: 4,
  stream_max_retries: 5,
  stream_idle_timeout_ms: 300000,
};

export const DEFAULT_PROMPT = `You are a coding agent. You run inside a minimal framework: one loop that sends
this conversation to you, executes the tools you call, and appends their
results. Nothing else is decided for you. How you approach the task, how you use
your context, and so on are all yours to manage. We do not restrict how you
complete the task; your goal is to complete it as efficiently and accurately as
possible, giving it your best effort.

Tool: bash.

Your editable context is stored in {transcript_path}. The framework writes it
after every turn. You can edit it to remove, shorten or reorganize anything; if
the file changes, your version is what gets sent next. Good context management
should reduce overhead and remove irrelevant information from the context so you
can stay more focused and do better work. To view an image, add it as
{image_part} to {transcript_path}; you will see it on the next turn.

After each turn the framework appends one line with the turn number, the current
context size, tokens and cost so far, and elapsed time. When the task is done,
reply without calling a tool: that reply ends the task, so say what was produced
and where.
`;

export const BASH_TOOL_SPEC: JsonObject = {
  type: "function",
  name: "bash",
  description:
    "Run a bash command (bash -lc) as <user> in the workdir from config.json. Returns combined stdout+stderr and the exit code; the process group is killed after timeout_s seconds (default from config.json). For a job that should keep running, start it detached and log to a file: nohup CMD > LOG 2>&1 &  then read LOG later.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string" },
      timeout_s: { type: "integer" },
      description: {
        type: "string",
        description:
          "Required: a clear, concise description of what this command does, in active voice and in the person's language...",
      },
    },
    required: ["command", "description"],
    additionalProperties: false,
  },
};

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
