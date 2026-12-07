import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

type JsonObject = Record<string, any>;

type ToolCall = {
  callId: string;
  name: string;
  argumentsText: string;
};

type Digest = {
  items: JsonObject[];
  calls: ToolCall[];
  replyText: string;
  status: string;
  usage: JsonObject | null;
  refusal: boolean;
};

type Provider = {
  kind: "responses" | "chat";
  imagePartName: string;
  endpoint(): string;
  userMessage(text: string): JsonObject;
  harnessNote(text: string): JsonObject;
  toolResult(callId: string, output: string): JsonObject;
  buildBody(items: JsonObject[], promptText: string, omitChatStreamOptions: boolean): JsonObject;
  inputItems(items: JsonObject[]): JsonObject[];
  digestStreamEvent(state: JsonObject, eventName: string, data: JsonObject): void;
  digestStreamDone(state: JsonObject): Digest;
  digestJson(json: JsonObject): Digest;
  unpairedToolCalls(items: JsonObject[]): ToolCall[];
  dropReasoning(items: JsonObject[]): { items: JsonObject[]; removed: number };
  replaceImages(items: JsonObject[]): { items: JsonObject[]; replaced: number };
};

class HttpError extends Error {
  status: number;
  body: string;
  retryAfter: string | null;

  constructor(status: number, body: string, retryAfter: string | null = null) {
    super(`HTTP ${status}: ${body.slice(0, 500)}`);
    this.status = status;
    this.body = body;
    this.retryAfter = retryAfter;
  }
}

class NetworkError extends Error {}
class StreamFailure extends Error {
  retryable: boolean;

  constructor(message: string, retryable = true) {
    super(message);
    this.retryable = retryable;
  }
}
class StreamInterrupted extends Error {}
class ContextFullError extends Error {}

const DEFAULT_CONFIG: JsonObject = {
  model: "gpt-6-astra",
  api_base: "https://api.openai.com/v1",
  provider: "openai-responses",
  api_key_env: "OPENAI_API_KEY",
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

const DEFAULT_PROMPT = `You are a coding agent. You run inside a minimal framework: one loop that sends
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

const BASH_TOOL_SPEC: JsonObject = {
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

const NON_RETRYABLE_CODES = new Set([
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

const sessionRoot = path.resolve(process.env.FREEHAND_SESSION || "./session");
const promptPath = path.join(sessionRoot, "prompt.md");
const configPath = path.join(sessionRoot, "config.json");
const taskPath = path.join(sessionRoot, "task.md");
const transcriptPath = path.join(sessionRoot, "transcript.json");
const logDir = path.join(sessionRoot, "log");
const journalPath = path.join(logDir, "journal.jsonl");
const harnessLogPath = path.join(logDir, "harness.log");
const outputsDir = path.join(logDir, "outputs");
const resultPath = path.join(logDir, "result.md");
const stateDir = path.join(sessionRoot, ".state");
const metaPath = path.join(stateDir, "meta.json");
const lastGoodPath = path.join(stateDir, "transcript.last_good.json");
const lastErrorPath = path.join(stateDir, "last_error.txt");

let cfg: JsonObject;
let provider: Provider;
let items: JsonObject[] = [];
let queuedHarnessNotes: string[] = [];
let meta: JsonObject;
let chatOmitStreamOptions = false;

function usageText(): string {
  return [
    "Usage:",
    "  freehand                 Run or resume the session in ./session",
    "  freehand <task>          Create session/task.md if needed, then run",
    "",
    "Set FREEHAND_SESSION to use another session directory.",
  ].join("\n");
}

function ensureDirs(): void {
  for (const dir of [sessionRoot, logDir, outputsDir, stateDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function atomicWrite(filePath: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, filePath);
}

function writeJsonAtomic(filePath: string, value: any): void {
  atomicWrite(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readJson(filePath: string): any {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function appendLine(filePath: string, line: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${line}\n`);
}

function journal(event: string, data: JsonObject = {}): void {
  appendLine(
    journalPath,
    JSON.stringify({ ts: new Date().toISOString(), event, ...data }),
  );
}

function logLine(message: string): void {
  const line = `${new Date().toISOString()} ${message}`;
  appendLine(harnessLogPath, line);
  console.log(line);
}

function transcriptText(value: JsonObject[]): string {
  return `${JSON.stringify({ items: value }, null, 2)}\n`;
}

function writeTranscript(): void {
  const text = transcriptText(items);
  atomicWrite(transcriptPath, text);
  meta.transcript_sha = sha256(text);
}

function saveMeta(): void {
  writeJsonAtomic(metaPath, meta);
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

function stripItemIds(item: JsonObject): JsonObject {
  const copy = cloneJson(item);
  if (["message", "reasoning", "function_call"].includes(copy.type)) {
    delete copy.id;
  }
  return copy;
}

function globMatches(pattern: string, value: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(value);
}

function coreEnvironment(): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (
      [
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "TERM",
        "TMPDIR",
        "TEMP",
        "TMP",
        "SYSTEMROOT",
        "COMSPEC",
        "PATHEXT",
      ].includes(key) ||
      key.startsWith("LC_") ||
      key === "LANG"
    ) {
      result[key] = value;
    }
  }
  return result;
}

function filteredEnvironment(policy: JsonObject | null): Record<string, string> {
  const effective = policy && typeof policy === "object" ? policy : {};
  const inherit = effective.inherit || "all";
  let env: Record<string, string> = {};

  if (inherit === "all") {
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined) env[key] = value;
    }
  } else if (inherit === "core") {
    env = coreEnvironment();
  }

  if (effective.ignore_default_excludes === false) {
    for (const key of Object.keys(env)) {
      if (/KEY|SECRET|TOKEN/i.test(key)) delete env[key];
    }
  }

  for (const pattern of effective.exclude || []) {
    for (const key of Object.keys(env)) {
      if (globMatches(String(pattern), key)) delete env[key];
    }
  }

  if (Array.isArray(effective.include_only)) {
    const kept: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
      if (effective.include_only.some((pattern: any) => globMatches(String(pattern), key))) {
        kept[key] = value;
      }
    }
    env = kept;
  }

  for (const [key, value] of Object.entries(effective.set || {})) {
    env[key] = String(value);
  }
  env.FREEHAND_SESSION = sessionRoot;
  return env;
}

function extractErrorCode(body: string): string | null {
  try {
    const parsed = JSON.parse(body);
    return parsed?.error?.code || parsed?.code || null;
  } catch {
    return null;
  }
}

function isContextOverflow(status: number, body: string): boolean {
  const lower = body.toLowerCase();
  return (
    status === 413 ||
    lower.includes("context_length_exceeded") ||
    lower.includes("prompt too long") ||
    lower.includes("context window") ||
    lower.includes("maximum context")
  );
}

function hasNonRetryableCode(body: string): boolean {
  const code = extractErrorCode(body);
  return code !== null && NON_RETRYABLE_CODES.has(code);
}

function backoffSeconds(attempt: number, retryAfter: string | null = null): number {
  let seconds = 0.2 * 2 ** attempt * (0.9 + Math.random() * 0.2);
  if (retryAfter) {
    const numeric = Number(retryAfter);
    if (Number.isFinite(numeric)) {
      seconds = Math.max(seconds, numeric);
    } else {
      const dateMs = Date.parse(retryAfter);
      if (Number.isFinite(dateMs)) {
        seconds = Math.max(seconds, (dateMs - Date.now()) / 1000);
      }
    }
  }
  return Math.min(seconds, 30);
}

async function sleepSeconds(seconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, seconds * 1000)));
}

function responsesProvider(): Provider {
  return {
    kind: "responses",
    imagePartName: "an input_image part",
    endpoint() {
      return `${cfg.api_base.replace(/\/$/, "")}/responses`;
    },
    userMessage(text: string): JsonObject {
      return {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      };
    },
    harnessNote(text: string): JsonObject {
      return {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text }],
      };
    },
    toolResult(callId: string, output: string): JsonObject {
      return { type: "function_call_output", call_id: callId, output };
    },
    buildBody(inputItems: JsonObject[], promptText: string): JsonObject {
      const body: JsonObject = {
        model: cfg.model,
        instructions: promptText,
        input: inputItems,
        tools: [BASH_TOOL_SPEC],
        parallel_tool_calls: cfg.parallel_tool_calls,
        reasoning: { effort: cfg.reasoning_effort },
        store: false,
        include: ["reasoning.encrypted_content"],
        stream: cfg.stream,
      };
      if (cfg.max_output_tokens !== null && cfg.max_output_tokens !== undefined) {
        body.max_output_tokens = cfg.max_output_tokens;
      }
      if (cfg.prompt_cache_key) {
        body.prompt_cache_key = meta.session_id;
      }
      return body;
    },
    inputItems(input: JsonObject[]): JsonObject[] {
      return input.map(stripItemIds);
    },
    digestStreamEvent(state: JsonObject, eventName: string, data: JsonObject): void {
      const type = data.type || eventName;
      if (type === "response.output_item.done") {
        state.outputItems.set(
          Number(data.output_index ?? data.item?.output_index ?? state.outputItems.size),
          data.item,
        );
      } else if (type === "response.completed" || type === "response.incomplete") {
        state.finalResponse = data.response;
      } else if (type === "response.failed") {
        const failure = data.response || data;
        const code = failure?.error?.code || failure?.code;
        throw new StreamFailure(
          `response failed: ${JSON.stringify(failure)}`,
          !(code && NON_RETRYABLE_CODES.has(code)),
        );
      } else if (type === "error") {
        const code = data?.error?.code || data?.code;
        throw new StreamFailure(
          `stream error: ${JSON.stringify(data)}`,
          !(code && NON_RETRYABLE_CODES.has(code)),
        );
      }
    },
    digestStreamDone(state: JsonObject): Digest {
      if (!state.finalResponse) {
        throw new StreamInterrupted("stream ended without response.completed or response.incomplete");
      }
      const response = cloneJson(state.finalResponse);
      if (!Array.isArray(response.output) || response.output.length === 0) {
        response.output = [...state.outputItems.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, item]) => item);
      }
      return digestResponsesJson(response);
    },
    digestJson(json: JsonObject): Digest {
      return digestResponsesJson(json);
    },
    unpairedToolCalls(input: JsonObject[]): ToolCall[] {
      const answered = new Set(
        input
          .filter((item) => item.type === "function_call_output")
          .map((item) => String(item.call_id)),
      );
      return input
        .filter((item) => item.type === "function_call" && !answered.has(String(item.call_id)))
        .map((item) => ({
          callId: String(item.call_id),
          name: String(item.name || "bash"),
          argumentsText: String(item.arguments || ""),
        }));
    },
    dropReasoning(input: JsonObject[]): { items: JsonObject[]; removed: number } {
      const kept = input.filter((item) => item.type !== "reasoning");
      return { items: kept, removed: input.length - kept.length };
    },
    replaceImages(input: JsonObject[]): { items: JsonObject[]; replaced: number } {
      let replaced = 0;
      const copy = cloneJson(input);
      for (const item of copy) {
        if (!Array.isArray(item.content)) continue;
        item.content = item.content.map((part: JsonObject) => {
          if (part.type === "input_image") {
            replaced += 1;
            return {
              type: "input_text",
              text: "[harness] an attached image was removed because the API rejected image input",
            };
          }
          return part;
        });
      }
      return { items: copy, replaced };
    },
  };
}

function normalizeChatToolCall(call: JsonObject): ToolCall {
  return {
    callId: String(call.id || call.call_id || ""),
    name: String(call.function?.name || call.name || "bash"),
    argumentsText: String(call.function?.arguments || call.arguments || ""),
  };
}

function digestResponsesJson(response: JsonObject): Digest {
  const output = Array.isArray(response.output) ? response.output : [];
  const kept: JsonObject[] = [];
  const calls: ToolCall[] = [];
  let replyText = "";
  let refusal = false;

  for (const item of output) {
    if (item.type === "reasoning") {
      if (cfg.keep_reasoning_items && item.encrypted_content) kept.push(cloneJson(item));
      continue;
    }
    if (item.type === "message" || item.type === "function_call") {
      kept.push(cloneJson(item));
    }
    if (item.type === "function_call") {
      calls.push({
        callId: String(item.call_id || item.id || ""),
        name: String(item.name || "bash"),
        argumentsText: String(item.arguments || ""),
      });
    }
    if (item.type === "message") {
      if (typeof item.content === "string") replyText += item.content;
      if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type === "output_text" || part.type === "text") replyText += part.text || "";
          if (part.type === "refusal") {
            refusal = true;
            replyText += part.refusal || part.text || "";
          }
        }
      }
      if (item.refusal) {
        refusal = true;
        replyText += String(item.refusal);
      }
    }
  }

  return {
    items: kept,
    calls,
    replyText,
    status: response.status || "completed",
    usage: response.usage || null,
    refusal,
  };
}

function digestChatPayload(payload: JsonObject): Digest {
  const message = payload.message || payload.choices?.[0]?.message || payload;
  const finishReason = payload.finish_reason || payload.choices?.[0]?.finish_reason || "stop";
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const assistantMessage: JsonObject = {
    role: "assistant",
    content: message.content || "",
  };
  if (toolCalls.length > 0) assistantMessage.tool_calls = toolCalls;
  if (message.refusal) assistantMessage.refusal = message.refusal;

  return {
    items: [assistantMessage],
    calls: toolCalls.map(normalizeChatToolCall),
    replyText: typeof message.content === "string" ? message.content : "",
    status: finishReason === "length" ? "incomplete" : "completed",
    usage: payload.usage || null,
    refusal: Boolean(message.refusal),
  };
}

function chatProvider(): Provider {
  return {
    kind: "chat",
    imagePartName: "an image_url part",
    endpoint() {
      return `${cfg.api_base.replace(/\/$/, "")}/chat/completions`;
    },
    userMessage(text: string): JsonObject {
      return { role: "user", content: text };
    },
    harnessNote(text: string): JsonObject {
      return { role: "system", content: text };
    },
    toolResult(callId: string, output: string): JsonObject {
      return { role: "tool", tool_call_id: callId, content: output };
    },
    buildBody(inputItems: JsonObject[], promptText: string, omitStreamOptions: boolean): JsonObject {
      const body: JsonObject = {
        model: cfg.model,
        messages: [{ role: "system", content: promptText }, ...inputItems],
        tools: [
          {
            type: "function",
            function: {
              name: BASH_TOOL_SPEC.name,
              description: BASH_TOOL_SPEC.description,
              parameters: BASH_TOOL_SPEC.parameters,
            },
          },
        ],
        parallel_tool_calls: cfg.parallel_tool_calls,
        stream: cfg.stream,
      };
      if (cfg.stream && !omitStreamOptions) {
        body.stream_options = { include_usage: true };
      }
      if (cfg.max_output_tokens !== null && cfg.max_output_tokens !== undefined) {
        body.max_tokens = cfg.max_output_tokens;
      }
      return body;
    },
    inputItems(input: JsonObject[]): JsonObject[] {
      return cloneJson(input);
    },
    digestStreamEvent(state: JsonObject, _eventName: string, data: JsonObject): void {
      state.sawAny = true;
      if (data.usage) state.usage = data.usage;
      for (const choice of data.choices || []) {
        if (choice.finish_reason) state.finishReason = choice.finish_reason;
        const delta = choice.delta || {};
        if (typeof delta.content === "string") state.content += delta.content;
        if (delta.refusal) state.refusal = String(delta.refusal);
        for (const toolDelta of delta.tool_calls || []) {
          const index = Number(toolDelta.index || 0);
          if (!state.toolCalls.has(index)) {
            state.toolCalls.set(index, {
              id: toolDelta.id || "",
              type: "function",
              function: { name: "", arguments: "" },
            });
          }
          const current = state.toolCalls.get(index);
          if (toolDelta.id) current.id = toolDelta.id;
          if (toolDelta.function?.name) current.function.name += toolDelta.function.name;
          if (toolDelta.function?.arguments) current.function.arguments += toolDelta.function.arguments;
        }
      }
    },
    digestStreamDone(state: JsonObject): Digest {
      if (!state.sawAny || !state.finishReason) {
        throw new StreamInterrupted("chat stream ended before a finish_reason");
      }
      const toolCalls = [...state.toolCalls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, call]) => call);
      return digestChatPayload({
        message: {
          role: "assistant",
          content: state.content,
          refusal: state.refusal,
          tool_calls: toolCalls,
        },
        finish_reason: state.finishReason,
        usage: state.usage,
      });
    },
    digestJson(json: JsonObject): Digest {
      return digestChatPayload(json);
    },
    unpairedToolCalls(input: JsonObject[]): ToolCall[] {
      const answered = new Set(
        input
          .filter((item) => item.role === "tool")
          .map((item) => String(item.tool_call_id)),
      );
      const missing: ToolCall[] = [];
      for (const item of input) {
        if (item.role !== "assistant" || !Array.isArray(item.tool_calls)) continue;
        for (const call of item.tool_calls) {
          const normalized = normalizeChatToolCall(call);
          if (!answered.has(normalized.callId)) missing.push(normalized);
        }
      }
      return missing;
    },
    dropReasoning(input: JsonObject[]): { items: JsonObject[]; removed: number } {
      return { items: input, removed: 0 };
    },
    replaceImages(input: JsonObject[]): { items: JsonObject[]; replaced: number } {
      let replaced = 0;
      const copy = cloneJson(input);
      for (const item of copy) {
        if (!Array.isArray(item.content)) continue;
        item.content = item.content.map((part: JsonObject) => {
          if (part.type === "image_url") {
            replaced += 1;
            return {
              type: "text",
              text: "[harness] an attached image was removed because the API rejected image input",
            };
          }
          return part;
        });
      }
      return { items: copy, replaced };
    },
  };
}

function makeProvider(): Provider {
  if (cfg.provider === "openai-responses") return responsesProvider();
  if (cfg.provider === "openai-chat") return chatProvider();
  throw new Error(`unsupported provider: ${cfg.provider}`);
}

function promptText(): string {
  const raw = fs.readFileSync(promptPath, "utf8");
  return raw
    .replaceAll("{transcript_path}", transcriptPath)
    .replaceAll("{image_part}", provider.imagePartName);
}

function requestHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const keyEnv = cfg.api_key_env;
  if (keyEnv) {
    const key = process.env[String(keyEnv)];
    if (key) headers.Authorization = `Bearer ${key}`;
  }
  if (cfg.prompt_cache_key && provider.kind === "responses") {
    headers.session_id = meta.session_id;
  }
  return headers;
}

function streamState(): JsonObject {
  return {
    outputItems: new Map<number, JsonObject>(),
    finalResponse: null,
    sawAny: false,
    finishReason: null,
    content: "",
    refusal: null,
    toolCalls: new Map<number, JsonObject>(),
    usage: null,
  };
}

async function parseSse(res: Response, resetIdle: () => void): Promise<Digest> {
  if (!res.body) throw new StreamInterrupted("response had no body");
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const state = streamState();
  let buffer = "";
  let eventName = "message";
  let dataLines: string[] = [];

  const dispatch = (): void => {
    if (dataLines.length === 0) {
      eventName = "message";
      return;
    }
    const dataText = dataLines.join("\n");
    const currentEvent = eventName;
    eventName = "message";
    dataLines = [];
    if (dataText === "[DONE]") return;
    let parsed: JsonObject;
    try {
      parsed = JSON.parse(dataText);
    } catch {
      return;
    }
    provider.digestStreamEvent(state, currentEvent, parsed);
  };

  const handleLine = (line: string): void => {
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line === "") {
      dispatch();
      return;
    }
    if (line.startsWith(":")) return;
    if (line.startsWith("event:")) {
      eventName = line.slice(6).trim();
    } else if (line.startsWith("data:")) {
      dataLines.push(line.slice(5).replace(/^ /, ""));
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      resetIdle();
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        handleLine(line);
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) handleLine(buffer);
    dispatch();
  } catch (error) {
    if (error instanceof StreamFailure || error instanceof StreamInterrupted) throw error;
    throw new StreamInterrupted(`stream interrupted: ${String(error)}`);
  }

  return provider.digestStreamDone(state);
}

async function singleModelAttempt(prompt: string): Promise<Digest> {
  const controller = new AbortController();
  const idleMs = Number(cfg.stream_idle_timeout_ms || 300000);
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(new Error("stream idle timeout")), idleMs);
  };
  resetIdle();

  let res: Response;
  const body = provider.buildBody(provider.inputItems(items), prompt, chatOmitStreamOptions);
  try {
    res = await fetch(provider.endpoint(), {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify(body),
      signal: controller.signal,
    });
  } catch (error) {
    if (idleTimer) clearTimeout(idleTimer);
    throw new NetworkError(`request failed before response: ${String(error)}`);
  }

  if (!res.ok) {
    if (idleTimer) clearTimeout(idleTimer);
    const responseBody = await res.text();
    throw new HttpError(res.status, responseBody, res.headers.get("retry-after"));
  }

  try {
    if (!cfg.stream) {
      const json = await res.json();
      return provider.digestJson(json);
    }
    return await parseSse(res, resetIdle);
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
  }
}

async function modelAttemptWithRequestRetries(prompt: string): Promise<Digest> {
  const maxRetries = Number(cfg.request_max_retries ?? 4);
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await singleModelAttempt(prompt);
    } catch (error) {
      if (error instanceof HttpError) {
        if (error.status >= 500 && attempt < maxRetries) {
          const delay = backoffSeconds(attempt, error.retryAfter);
          logLine(`model HTTP ${error.status}; retrying request in ${delay.toFixed(1)}s`);
          await sleepSeconds(delay);
          continue;
        }
        throw error;
      }
      if (error instanceof NetworkError && attempt < maxRetries) {
        const message = String(error.message || error);
        if (message.includes("ConnectionRefused") && provider.endpoint().includes("localhost") && attempt >= 2) {
          throw new NetworkError("connection refused to localhost after 3 tries; is the local model server running?");
        }
        const delay = backoffSeconds(attempt);
        logLine(`model request network error; retrying in ${delay.toFixed(1)}s`);
        await sleepSeconds(delay);
        continue;
      }
      throw error;
    }
  }
  throw new NetworkError("model request retry budget exhausted");
}

async function modelAttemptWithStreamRetries(prompt: string): Promise<Digest> {
  const maxRetries = Number(cfg.stream_max_retries ?? 5);
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    try {
      return await modelAttemptWithRequestRetries(prompt);
    } catch (error) {
      if (
        (error instanceof StreamInterrupted || (error instanceof StreamFailure && error.retryable)) &&
        attempt < maxRetries
      ) {
        const delay = backoffSeconds(attempt);
        logLine(`model stream interrupted; retrying in ${delay.toFixed(1)}s`);
        await sleepSeconds(delay);
        continue;
      }
      throw error;
    }
  }
  throw new StreamInterrupted("model stream retry budget exhausted");
}

function applyImageHealing(): boolean {
  const result = provider.replaceImages(items);
  if (result.replaced === 0) return false;
  items = result.items;
  queuedHarnessNotes.push(`[harness] removed ${result.replaced} image part(s) because the API rejected image input`);
  return true;
}

function applyReasoningHealing(): boolean {
  const result = provider.dropReasoning(items);
  if (result.removed === 0) return false;
  items = result.items;
  queuedHarnessNotes.push(`[harness] removed ${result.removed} reasoning item(s) because the API rejected them`);
  return true;
}

function applyUnpairedToolHealing(): boolean {
  const missing = provider.unpairedToolCalls(items);
  if (missing.length === 0) return false;
  for (const call of missing) {
    items.push(provider.toolResult(call.callId, "[harness] this tool call has no result: adding a synthetic error result to repair the transcript"));
  }
  queuedHarnessNotes.push(`[harness] added ${missing.length} missing tool result(s) after the API rejected unpaired tool calls`);
  return true;
}

function applyEditedPendingHealing(): boolean {
  if (!fs.existsSync(lastGoodPath)) return false;
  try {
    const restored = readJson(lastGoodPath);
    if (!Array.isArray(restored.items)) return false;
    items = restored.items;
    queuedHarnessNotes.push("[harness] your transcript edit was rejected by the API; the last accepted transcript was restored");
    return true;
  } catch {
    return false;
  }
}

function handleHttp400(error: HttpError): boolean {
  const body = error.body.toLowerCase();

  if (isContextOverflow(error.status, error.body)) {
    throw new ContextFullError("context window is full");
  }

  if (
    provider.kind === "chat" &&
    !chatOmitStreamOptions &&
    body.includes("stream_options")
  ) {
    chatOmitStreamOptions = true;
    logLine("chat API rejected stream_options; retrying without it");
    return true;
  }

  if (body.includes("edited_pending") && applyEditedPendingHealing()) return true;

  if (
    (body.includes("function_call") || body.includes("tool_call") || body.includes("tool call")) &&
    (body.includes("output") || body.includes("result") || body.includes("pair") || body.includes("call_id")) &&
    applyUnpairedToolHealing()
  ) {
    return true;
  }

  if ((body.includes("image") || body.includes("vision")) && applyImageHealing()) return true;

  if (
    (body.includes("reasoning") || body.includes("encrypted") || body.includes("thinking")) &&
    applyReasoningHealing()
  ) {
    return true;
  }

  return false;
}

async function callModel(): Promise<Digest> {
  const prompt = promptText();
  let healingAttempts = 0;
  while (true) {
    const inputSnapshot = cloneJson(items);
    try {
      journal("model_call", { turn: meta.turn, item_count: inputSnapshot.length });
      const result = await modelAttemptWithStreamRetries(prompt);
      writeJsonAtomic(lastGoodPath, { items: inputSnapshot });
      journal("model_result", {
        turn: meta.turn,
        status: result.status,
        tool_calls: result.calls.length,
        usage: result.usage,
      });
      return result;
    } catch (error) {
      if (error instanceof HttpError && isContextOverflow(error.status, error.body)) {
        throw new ContextFullError("context window is full");
      }
      if (error instanceof HttpError && error.status === 400 && healingAttempts < 8) {
        if (handleHttp400(error)) {
          healingAttempts += 1;
          journal("transcript_self_heal", { turn: meta.turn, attempt: healingAttempts });
          logLine("recovered transcript after API HTTP 400; retrying model call");
          continue;
        }
      }
      throw error;
    }
  }
}

const OUTPUT_FILE_LIMIT = 4 * 1024 * 1024;
const OUTPUT_HALF_LIMIT = 2 * 1024 * 1024;

class CappedOutput {
  private allParts: Buffer[] = [];
  private firstParts: Buffer[] = [];
  private tailParts: Buffer[] = [];
  private allBytes = 0;
  private firstBytes = 0;
  private tailBytes = 0;
  private overflow = false;
  totalBytes = 0;

  add(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;

    if (this.firstBytes < OUTPUT_HALF_LIMIT) {
      const wanted = OUTPUT_HALF_LIMIT - this.firstBytes;
      const part = Buffer.from(chunk.subarray(0, wanted));
      this.firstParts.push(part);
      this.firstBytes += part.length;
    }

    this.tailParts.push(Buffer.from(chunk));
    this.tailBytes += chunk.length;
    while (this.tailBytes > OUTPUT_HALF_LIMIT && this.tailParts.length > 0) {
      const excess = this.tailBytes - OUTPUT_HALF_LIMIT;
      const first = this.tailParts[0];
      if (first.length <= excess) {
        this.tailParts.shift();
        this.tailBytes -= first.length;
      } else {
        this.tailParts[0] = first.subarray(excess);
        this.tailBytes -= excess;
      }
    }

    if (!this.overflow) {
      const remaining = OUTPUT_FILE_LIMIT - this.allBytes;
      if (chunk.length <= remaining) {
        this.allParts.push(Buffer.from(chunk));
        this.allBytes += chunk.length;
      } else {
        if (remaining > 0) this.allParts.push(Buffer.from(chunk.subarray(0, remaining)));
        this.overflow = true;
      }
    }
  }

  finish(): Buffer {
    if (!this.overflow) return Buffer.concat(this.allParts);
    const first = Buffer.concat(this.firstParts).subarray(0, OUTPUT_HALF_LIMIT);
    const tail = Buffer.concat(this.tailParts).subarray(0, OUTPUT_HALF_LIMIT);
    const marker = Buffer.from(
      `\n…[output truncated: ${this.totalBytes} bytes total; first and last 2MB kept]…\n`,
    );
    return Buffer.concat([first, marker, tail]);
  }
}

async function collectStream(stream: ReadableStream<Uint8Array> | null, output: CappedOutput): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    output.add(Buffer.from(value));
  }
}

function killProcessTree(proc: any): void {
  if (process.platform === "win32") {
    try {
      proc.kill();
    } catch {}
    return;
  }
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch {
    try {
      proc.kill();
    } catch {}
  }
}

function truncateMiddle(text: string, maxChars: number, outputPath: string): string {
  if (text.length <= maxChars) return text;
  const available = Math.max(0, maxChars - 120);
  const head = Math.ceil(available / 2);
  const tail = Math.floor(available / 2);
  const omitted = text.length - head - tail;
  const marker = `\n…[${omitted} chars truncated; full output: ${outputPath}]…\n`;
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

async function runBashTool(args: JsonObject, outputPath: string): Promise<string> {
  if (typeof args.command !== "string" || args.command.length === 0) {
    return "[error] bash command must be a non-empty string";
  }
  let timeoutS = args.timeout_s === undefined ? Number(cfg.bash_timeout_s || 120) : Number(args.timeout_s);
  if (!Number.isFinite(timeoutS) || timeoutS < 1 || timeoutS > 86400) {
    return "[error] timeout_s must be a number in the range 1-86400";
  }
  timeoutS = Math.floor(timeoutS);

  fs.writeFileSync(outputPath, `$ ${args.command}\n`);
  const workdir = path.resolve(String(cfg.workdir || "."));
  const env = filteredEnvironment(cfg.shell_environment_policy);
  const isWindows = process.platform === "win32";
  const spawnArgs = isWindows
    ? ["cmd", "/c", args.command]
    : ["sh", "-c", 'exec bash -lc "$1" 2>&1', "freehand-bash", args.command];

  const started = performance.now();
  const output = new CappedOutput();
  let proc: any;
  try {
    proc = Bun.spawn(spawnArgs, {
      cwd: workdir,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: !isWindows,
    });
  } catch (error) {
    return `[error] failed to spawn command: ${String(error)}`;
  }

  const collectors = [
    collectStream(proc.stdout as ReadableStream<Uint8Array> | null, output),
    collectStream(proc.stderr as ReadableStream<Uint8Array> | null, output),
  ];
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(proc);
  }, timeoutS * 1000);

  let exitCode: number;
  try {
    exitCode = await proc.exited;
  } finally {
    clearTimeout(timer);
  }
  await Promise.race([
    Promise.allSettled(collectors),
    new Promise((resolve) => setTimeout(resolve, 1000)),
  ]);

  const body = output.finish();
  fs.writeFileSync(outputPath, Buffer.concat([Buffer.from(`$ ${args.command}\n`), body]));
  const elapsed = (performance.now() - started) / 1000;
  let text = body.toString("utf8");
  text = truncateMiddle(text, Number(cfg.tool_output_max_chars || 40000), outputPath);
  if (timedOut) {
    return `${text}\n[killed after ${timeoutS}s timeout]`;
  }
  return `${text}\n[exit ${exitCode}, ${elapsed.toFixed(1)}s]`;
}

function validTranscript(value: any): value is { items: JsonObject[] } {
  return value && typeof value === "object" && Array.isArray(value.items);
}

function adoptEditedTranscript(preserveCount: number | null): void {
  if (!fs.existsSync(transcriptPath)) return;
  let currentText: string;
  try {
    currentText = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return;
  }
  const currentSha = sha256(currentText);
  if (currentSha === meta.transcript_sha) return;

  try {
    const parsed = JSON.parse(currentText);
    if (!validTranscript(parsed)) throw new Error("transcript.items must be an array");
    const appended = preserveCount === null ? [] : items.slice(preserveCount);
    items = [...parsed.items, ...appended];
    meta.transcript_sha = currentSha;
    journal("transcript_adopted", { turn: meta.turn, item_count: items.length });
  } catch (error) {
    queuedHarnessNotes.push(
      `[harness] transcript.json could not be parsed after an edit (${String(error)}); the previous in-memory transcript is still in use`,
    );
    journal("transcript_edit_rejected", { turn: meta.turn, error: String(error) });
  }
}

function flushHarnessNotes(): void {
  if (queuedHarnessNotes.length === 0) return;
  items.push(provider.harnessNote(queuedHarnessNotes.join("\n")));
  queuedHarnessNotes = [];
}

function usageNumbers(usage: JsonObject | null): { input: number; cached: number; output: number; total: number } {
  if (!usage) return { input: 0, cached: 0, output: 0, total: 0 };
  const input = Number(usage.input_tokens ?? usage.prompt_tokens ?? 0);
  const output = Number(usage.output_tokens ?? usage.completion_tokens ?? 0);
  const cached = Number(
    usage.input_tokens_details?.cached_tokens ??
      usage.prompt_tokens_details?.cached_tokens ??
      usage.cached_tokens ??
      0,
  );
  const total = Number(usage.total_tokens ?? input + output);
  return { input, cached, output, total };
}

function accountUsage(usage: JsonObject | null): void {
  const numbers = usageNumbers(usage);
  meta.input_tokens += numbers.input;
  meta.cached_input_tokens += numbers.cached;
  meta.output_tokens += numbers.output;
  meta.total_tokens += numbers.total;
  meta.last_context_tokens = numbers.total;
}

function elapsedMinutes(): number {
  return (Date.now() - Date.parse(meta.started_at)) / 60000;
}

function appendStatusLine(): void {
  if (!cfg.status_line) return;
  const line =
    `[harness] turn ${meta.turn} | context ${meta.last_context_tokens} tokens | ` +
    `total in ${meta.input_tokens} (cached ${meta.cached_input_tokens}) out ${meta.output_tokens} | ` +
    `$${Number(meta.cost_usd || 0).toFixed(4)} | ${elapsedMinutes().toFixed(1)} min elapsed`;
  items.push(provider.harnessNote(line));
}

function repairToolPairs(): void {
  const missing = provider.unpairedToolCalls(items);
  for (const call of missing) {
    items.push(
      provider.toolResult(
        call.callId,
        "[harness] this tool call has no result: the agent process stopped before it returned",
      ),
    );
  }
  if (missing.length > 0) {
    journal("crash_resume_repair", { repaired: missing.length });
    logLine(`repaired ${missing.length} unpaired tool call(s) after crash resume`);
  }
}

function finalResult(status: string, summary: string): void {
  meta.status = status;
  saveMeta();
  writeTranscript();
  const body = [
    "# FreeHand result",
    "",
    `Status: \`${status}\``,
    "",
    summary || "(no final reply)",
    "",
  ].join("\n");
  atomicWrite(resultPath, body);
  journal("finished", { status, summary_chars: summary.length });
  logLine(`finished with status ${status}; result written to ${resultPath}`);
}

async function runLoop(): Promise<void> {
  while (true) {
    if (meta.turn >= Number(cfg.max_turns || 1000)) {
      finalResult("stopped_max_turns", "");
      return;
    }
    if (
      cfg.max_cost_usd !== null &&
      cfg.max_cost_usd !== undefined &&
      Number(meta.cost_usd || 0) >= Number(cfg.max_cost_usd)
    ) {
      finalResult("stopped_max_cost", "");
      return;
    }

    adoptEditedTranscript(null);
    flushHarnessNotes();
    writeTranscript();
    meta.turn += 1;
    saveMeta();

    const turnStartLen = items.length;
    let digest: Digest;
    try {
      digest = await callModel();
    } catch (error) {
      if (error instanceof ContextFullError) {
        finalResult("context_full", "");
        return;
      }
      throw error;
    }

    accountUsage(digest.usage);
    items.push(...digest.items);

    if (digest.refusal) {
      finalResult("stopped_refusal", digest.replyText);
      return;
    }

    for (let index = 0; index < digest.calls.length; index += 1) {
      const call = digest.calls[index];
      const outputPath = path.join(
        outputsDir,
        `t${String(meta.turn).padStart(3, "0")}_c${index + 1}.txt`,
      );
      journal("tool_call", {
        turn: meta.turn,
        index: index + 1,
        name: call.name,
        arguments: call.argumentsText,
      });
      let parsedArgs: JsonObject;
      let result: string;
      try {
        parsedArgs = JSON.parse(call.argumentsText || "{}");
        if (call.name !== "bash") {
          result = `[error] unknown tool: ${call.name}`;
        } else {
          result = await runBashTool(parsedArgs, outputPath);
        }
      } catch (error) {
        result = `[error] invalid tool arguments JSON: ${String(error)}`;
      }
      items.push(provider.toolResult(call.callId, result));
      journal("tool_result", {
        turn: meta.turn,
        index: index + 1,
        output_path: outputPath,
        result_preview: result.slice(0, 1000),
      });
    }

    adoptEditedTranscript(turnStartLen);
    appendStatusLine();
    writeTranscript();
    saveMeta();

    if (digest.calls.length === 0 && digest.status !== "incomplete") {
      finalResult("done", digest.replyText);
      return;
    }
  }
}

function initializeFiles(): void {
  ensureDirs();
  if (!fs.existsSync(configPath)) writeJsonAtomic(configPath, DEFAULT_CONFIG);
  if (!fs.existsSync(promptPath)) atomicWrite(promptPath, DEFAULT_PROMPT);

  let userConfig: JsonObject = {};
  try {
    userConfig = readJson(configPath);
  } catch (error) {
    throw new Error(`could not parse ${configPath}: ${String(error)}`);
  }
  cfg = { ...DEFAULT_CONFIG, ...userConfig };
  provider = makeProvider();
}

function initializeTaskAndTranscript(): void {
  const cliTask = process.argv.slice(2).join(" ").trim();
  if (cliTask.length > 0) {
    if (!fs.existsSync(taskPath)) {
      atomicWrite(taskPath, `${cliTask}\n`);
    } else if (fs.readFileSync(taskPath, "utf8").trim() !== cliTask) {
      throw new Error(
        `${taskPath} already exists with different content; use a new FREEHAND_SESSION or edit the file manually`,
      );
    }
  }

  if (!fs.existsSync(taskPath)) {
    throw new Error(`missing ${taskPath}; create it or run: freehand <task>`);
  }
  const task = fs.readFileSync(taskPath, "utf8").trim();
  if (!task) throw new Error(`${taskPath} is empty`);

  const hadMeta = fs.existsSync(metaPath);
  if (hadMeta) {
    meta = readJson(metaPath);
  } else {
    meta = {
      turn: 0,
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      last_context_tokens: 0,
      cost_usd: 0,
      status: "running",
      transcript_sha: "",
      session_id: randomUUID(),
      started_at: new Date().toISOString(),
    };
  }
  meta.session_id ||= randomUUID();
  meta.started_at ||= new Date().toISOString();

  if (fs.existsSync(transcriptPath)) {
    const parsed = readJson(transcriptPath);
    if (!validTranscript(parsed)) throw new Error(`${transcriptPath} is not a valid transcript`);
    items = parsed.items;
    meta.transcript_sha = sha256(fs.readFileSync(transcriptPath, "utf8"));
  } else {
    items = [provider.userMessage(task)];
    writeTranscript();
  }

  if (hadMeta) repairToolPairs();
  writeTranscript();
  saveMeta();
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(usageText());
    return;
  }

  ensureDirs();
  try {
    initializeFiles();
    initializeTaskAndTranscript();

    if (cfg.api_key_env && !process.env[String(cfg.api_key_env)]) {
      throw new Error(`missing API key environment variable ${cfg.api_key_env}`);
    }

    journal("session_start", {
      session_id: meta.session_id,
      provider: cfg.provider,
      model: cfg.model,
      resumed: meta.turn > 0,
    });
    logLine(`session ${meta.session_id} started in ${sessionRoot}`);
    await runLoop();
  } catch (error) {
    const text = error instanceof Error ? error.stack || error.message : String(error);
    atomicWrite(lastErrorPath, `${text}\n`);
    if (meta) {
      meta.status = "error";
      try {
        saveMeta();
      } catch {}
    }
    journal("error", { error: text });
    console.error(text);
    process.exitCode = 1;
  }
}

await main();
