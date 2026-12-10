import fs from "node:fs";
import { lastGoodPath } from "./constants";
import { parseSse, promptText, requestHeaders } from "./client";
import { runtime } from "./state";
import { flushHarnessNotes } from "./transcript";
import {
  ContextFullError,
  HttpError,
  NetworkError,
  StreamFailure,
  StreamInterrupted,
  type Digest,
  type JsonObject,
} from "./types";
import { backoffSeconds, cloneJson, isContextOverflow, sleepSeconds } from "./utils";
import { journal, logLine, readJson, saveMeta, writeTranscript } from "./storage";

const UNPAIRED_RE = /`tool_use` ids were found without `tool_result` blocks|no tool output found for function call|must be followed by tool messages responding to each|number of function response parts|not the same number of function calls and responses/i;

export async function singleModelAttempt(prompt: string): Promise<Digest> {
  const controller = new AbortController();
  const idleMs = Number(runtime.cfg.stream_idle_timeout_ms || 300000);
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  const resetIdle = (): void => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => controller.abort(new Error("stream idle timeout")), idleMs);
  };
  resetIdle();

  let res: Response;
  const socket = process.env.FREEHAND_API_SOCKET;
  const body = runtime.provider.buildBody(runtime.provider.inputItems(runtime.items), prompt, runtime.chatOmitStreamOptions);
  try {
    res = await fetch(runtime.provider.endpoint(), {
      method: "POST",
      headers: requestHeaders(),
      body: JSON.stringify(body),
      signal: controller.signal,
      ...(socket ? { unix: socket } : {}),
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
    if (!runtime.cfg.stream) {
      const json = (await res.json()) as JsonObject;
      return runtime.provider.digestJson(json);
    }
    return await parseSse(res, resetIdle);
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
  }
}

export async function modelAttemptWithRequestRetries(prompt: string): Promise<Digest> {
  const maxRetries = Number(runtime.cfg.request_max_retries ?? 4);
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
        if (message.includes("ConnectionRefused") && runtime.provider.endpoint().includes("localhost") && attempt >= 2) {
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

export async function modelAttemptWithStreamRetries(prompt: string): Promise<Digest> {
  const maxRetries = Number(runtime.cfg.stream_max_retries ?? 5);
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

export function applyImageHealing(): boolean {
  const result = runtime.provider.replaceImages(runtime.items);
  if (result.replaced === 0) return false;
  runtime.items = result.items;
  runtime.queuedHarnessNotes.push(`[harness] removed ${result.replaced} image part(s) because the API rejected image input`);
  return true;
}

export function applyReasoningHealing(): boolean {
  const result = runtime.provider.dropReasoning(runtime.items);
  if (result.removed === 0) return false;
  runtime.items = result.items;
  runtime.queuedHarnessNotes.push(`[harness] removed ${result.removed} reasoning item(s) because the API rejected them`);
  return true;
}

export function applyUnpairedToolHealing(): boolean {
  const added = runtime.provider.repairToolPairs(
    runtime.items,
    "[harness] this tool call has no result: adding a synthetic error result to repair the transcript",
  );
  if (added === 0) return false;
  runtime.queuedHarnessNotes.push(`[harness] added ${added} missing tool result(s) after the API rejected unpaired tool calls`);
  return true;
}

export function applyEditedPendingHealing(): boolean {
  if (!runtime.editedPending || !fs.existsSync(lastGoodPath)) return false;
  try {
    const restored = readJson(lastGoodPath);
    if (!Array.isArray(restored.items)) return false;
    runtime.items = restored.items;
    runtime.editedPending = false;
    runtime.queuedHarnessNotes.push("[harness] the API rejected your edited transcript; the last accepted transcript was restored.");
    journal("transcript_revert", { turn: runtime.meta.turn });
    writeTranscript();
    saveMeta();
    return true;
  } catch {
    return false;
  }
}

export function handleHttp400(error: HttpError): boolean {
  const body = error.body.toLowerCase();

  if (isContextOverflow(error.status, error.body)) {
    throw new ContextFullError("context window is full");
  }

  if (
    runtime.provider.kind === "chat" &&
    !runtime.chatOmitStreamOptions &&
    body.includes("stream_options")
  ) {
    runtime.chatOmitStreamOptions = true;
    logLine("chat API rejected stream_options; retrying without it");
    return true;
  }

  if (applyEditedPendingHealing()) return true;

  if (UNPAIRED_RE.test(error.body) && applyUnpairedToolHealing()) {
    return true;
  }

  if ((body.includes("image") || body.includes("vision") || body.includes("multimodal")) && applyImageHealing()) return true;

  if (
    (body.includes("reasoning") || body.includes("encrypted") || body.includes("thinking") || body.includes("signature") || body.includes("thought")) &&
    applyReasoningHealing()
  ) {
    return true;
  }

  return false;
}

export async function callModel(): Promise<Digest> {
  const prompt = promptText();
  let healingAttempts = 0;
  while (true) {
    try {
      journal("model_call", { turn: runtime.meta.turn, item_count: runtime.items.length });
      const result = await modelAttemptWithStreamRetries(prompt);
      journal("model_result", {
        turn: runtime.meta.turn,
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
          flushHarnessNotes();
          writeTranscript();
          saveMeta();
          journal("transcript_self_heal", { turn: runtime.meta.turn, attempt: healingAttempts });
          logLine("recovered transcript after API HTTP 400; retrying model call");
          continue;
        }
      }
      throw error;
    }
  }
}
