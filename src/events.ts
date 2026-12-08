import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { eventsDir, eventsJsonlPath } from "./constants";
import { runtime } from "./state";
import { appendLine, atomicWrite } from "./storage";
import type { Digest, JsonObject, ToolCall, ToolExecutionResult } from "./types";

export type AgentEvent = {
  id: string;
  seq: number;
  kind: string;
  source: string;
  timestamp: string;
  [key: string]: any;
};

let nextSeq = 1;

export function initializeEventLog(): void {
  fs.mkdirSync(eventsDir, { recursive: true });
  let maxSeq = 0;
  for (const name of fs.readdirSync(eventsDir)) {
    const match = /^(\d+)\.json$/.exec(name);
    if (match) maxSeq = Math.max(maxSeq, Number(match[1]));
  }
  try {
    for (const line of fs.readFileSync(eventsJsonlPath, "utf8").split("\n").filter(Boolean)) {
      const parsed = JSON.parse(line);
      if (Number.isFinite(parsed.seq)) maxSeq = Math.max(maxSeq, Number(parsed.seq));
    }
  } catch {}
  nextSeq = maxSeq + 1;
}

export function appendEvent(kind: string, source: string, data: JsonObject = {}): AgentEvent {
  const event: AgentEvent = {
    id: randomUUID(),
    seq: nextSeq,
    kind,
    source,
    timestamp: new Date().toISOString(),
    ...data,
  };
  nextSeq += 1;
  const line = JSON.stringify(event);
  appendLine(eventsJsonlPath, line);
  atomicWrite(path.join(eventsDir, `${String(event.seq).padStart(5, "0")}.json`), `${JSON.stringify(event, null, 2)}\n`);
  if (runtime.jsonEvents) console.log(line);
  return event;
}

function textFromMessageContent(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!part || typeof part !== "object") return "";
      return part.text || part.refusal || "";
    })
    .join("");
}

export function appendUserMessageEvent(text: string): AgentEvent {
  return appendEvent("MessageEvent", "user", {
    llm_message: { role: "user", content: [{ type: "text", text }] },
  });
}

export function appendAssistantEvents(digest: Digest): void {
  if (digest.replyText.trim().length > 0) {
    appendEvent("MessageEvent", "agent", {
      llm_response_id: digest.responseId || null,
      llm_message: {
        role: "assistant",
        content: [{ type: "text", text: digest.replyText }],
        reasoning_content: digest.reasoningContent || null,
      },
    });
  }
}

export function appendTranscriptMessageEvents(items: JsonObject[], source = "system"): void {
  for (const item of items) {
    const role = item.role || "developer";
    const text = textFromMessageContent(item.content);
    if (!text) continue;
    appendEvent("MessageEvent", source, {
      llm_message: { role, content: [{ type: "text", text }] },
      transcript_item_type: item.type || null,
    });
  }
}

export function appendActionEvent(
  call: ToolCall,
  args: JsonObject | null,
  turn: number,
): AgentEvent {
  return appendEvent("ActionEvent", "agent", {
    turn,
    tool_name: call.name,
    tool_call_id: call.callId,
    action: args || { raw_arguments: call.argumentsText },
    security_risk: args?.security_risk || null,
    summary: args?.summary || null,
  });
}

export function appendObservationEvent(
  call: ToolCall,
  result: ToolExecutionResult,
  turn: number,
  actionEventId?: string,
): AgentEvent {
  return appendEvent("ObservationEvent", "environment", {
    turn,
    action_id: actionEventId || null,
    tool_name: call.name,
    tool_call_id: call.callId,
    observation: result.observation || { content: result.text, is_error: Boolean(result.isError) },
    is_error: Boolean(result.isError),
  });
}

export function appendErrorEvent(error: unknown, data: JsonObject = {}): AgentEvent {
  const message = error instanceof Error ? error.message : String(error);
  return appendEvent("AgentErrorEvent", "environment", {
    error: message,
    ...data,
  });
}

export function appendCondensationEvent(data: JsonObject): AgentEvent {
  return appendEvent("CondensationEvent", "environment", data);
}

export function readEvents(): AgentEvent[] {
  if (!fs.existsSync(eventsJsonlPath)) return [];
  return fs
    .readFileSync(eventsJsonlPath, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}
