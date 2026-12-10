import fs from "node:fs";
import { promptPath, transcriptPath } from "./constants";
import { runtime } from "./state";
import type { Digest, JsonObject } from "./types";
import { StreamInterrupted, StreamFailure } from "./types";

export function promptText(): string {
  const raw = fs.readFileSync(promptPath, "utf8");
  return raw
    .replaceAll("{transcript_path}", transcriptPath)
    .replaceAll("{image_part}", runtime.provider.imagePartName);
}

export function requestHeaders(): Record<string, string> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const keyEnv = runtime.cfg.api_key_env;
  if (keyEnv) {
    const key = process.env[String(keyEnv)];
    if (key) headers.Authorization = `Bearer ${key}`;
  }
  if (runtime.cfg.prompt_cache_key && runtime.provider.kind === "responses") {
    headers.session_id = runtime.meta.session_id;
  }
  if (runtime.cfg.provider === "kilo-free") {
    headers["X-KiloCode-Version"] = "freehand-bun/0.1.0";
    headers["X-KiloCode-TaskId"] = runtime.meta.session_id;
    headers["x-kilocode-mode"] = "code";
  }
  return headers;
}

export function streamState(): JsonObject {
  return {
    outputItems: new Map<number, JsonObject>(),
    finalResponse: null,
    sawAny: false,
    finishReason: null,
    content: "",
    refusal: null,
    reasoning: "",
    reasoningDetails: [],
    sawDone: false,
    toolCalls: new Map<number, JsonObject>(),
    usage: null,
  };
}

export async function parseSse(res: Response, resetIdle: () => void): Promise<Digest> {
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
    if (dataText === "[DONE]") {
      state.sawDone = true;
      return;
    }
    let parsed: JsonObject;
    try {
      parsed = JSON.parse(dataText);
    } catch {
      return;
    }
    // Reset only on semantic SSE data, not blank frames, keepalives or junk.
    resetIdle();
    runtime.provider.digestStreamEvent(state, currentEvent, parsed);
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
      // Heartbeats alone cannot prove the model is making progress.
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        handleLine(line);
        if (state.sawDone) break;
      }
      if (state.sawDone) break;
    }
    if (!state.sawDone) {
      buffer += decoder.decode();
      if (buffer.length > 0) handleLine(buffer);
      dispatch();
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    if (error instanceof StreamFailure || error instanceof StreamInterrupted) throw error;
    throw new StreamInterrupted(`stream interrupted: ${String(error)}`);
  }

  if (state.sawDone) void reader.cancel().catch(() => {});
  return runtime.provider.digestStreamDone(state);
}
