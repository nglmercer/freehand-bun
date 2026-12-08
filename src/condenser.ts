import { appendCondensationEvent } from "./events";
import { modelAttemptWithStreamRetries } from "./model";
import { runtime } from "./state";
import { accountUsage } from "./transcript";
import { journal, logLine, saveMeta, writeTranscript } from "./storage";
import type { JsonObject } from "./types";

const SUMMARY_INPUT_MAX_CHARS = 60000;
const ITEM_RENDER_MAX_CHARS = 4000;

function itemText(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (typeof part === "string") return part;
      if (!part || typeof part !== "object") return "";
      return part.text || part.refusal || part.output || "";
    })
    .join("");
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  return `${value.slice(0, maxChars)}\n…[${value.length - maxChars} chars omitted]…`;
}

function renderItem(item: JsonObject): string {
  if (item.type === "function_call") {
    return `TOOL CALL ${item.name || "unknown"}(${truncate(String(item.arguments || ""), 1000)})`;
  }
  if (item.type === "function_call_output") {
    return `TOOL RESULT ${item.call_id || ""}: ${truncate(String(item.output || ""), ITEM_RENDER_MAX_CHARS)}`;
  }
  if (item.role === "tool") {
    return `TOOL RESULT ${item.tool_call_id || ""}: ${truncate(itemText(item.content), ITEM_RENDER_MAX_CHARS)}`;
  }
  if (Array.isArray(item.tool_calls)) {
    const calls = item.tool_calls
      .map((call: JsonObject) => `${call.function?.name || call.name || "unknown"}(${truncate(String(call.function?.arguments || call.arguments || ""), 700)})`)
      .join("; ");
    return `ASSISTANT TOOL CALLS: ${calls}`;
  }
  const role = item.role || item.type || "item";
  return `${String(role).toUpperCase()}: ${truncate(itemText(item.content), ITEM_RENDER_MAX_CHARS)}`;
}

function serializedItems(items: JsonObject[], maxChars: number): string {
  const chunks: string[] = [];
  let used = 0;
  for (let index = 0; index < items.length; index += 1) {
    const rendered = `[${index + 1}] ${renderItem(items[index])}\n`;
    if (used + rendered.length > maxChars) {
      chunks.push(`…[${items.length - index} additional older items omitted from the condenser input]…\n`);
      break;
    }
    chunks.push(rendered);
    used += rendered.length;
  }
  return chunks.join("");
}

function safeCutIndex(items: JsonObject[], required: number, keepFirst: number): number | null {
  const valid: number[] = [];
  for (let index = Math.max(keepFirst + 1, 1); index < items.length; index += 1) {
    const item = items[index];
    if (item.type !== "function_call_output" && item.role !== "tool") valid.push(index);
  }
  if (valid.length === 0) return null;
  return valid.find((index) => index >= required) ?? valid.at(-1) ?? null;
}

function deterministicSummary(forgotten: JsonObject[]): string {
  const first = forgotten.slice(0, 4).map(renderItem).join("\n");
  const last = forgotten.slice(-8).map(renderItem).join("\n");
  return [
    `Deterministic fallback summary of ${forgotten.length} condensed context items.`,
    "Oldest items:",
    first || "(none)",
    "Most recent condensed items:",
    last || "(none)",
  ].join("\n");
}

async function summarizeWithModel(forgotten: JsonObject[]): Promise<string> {
  const serialized = serializedItems(forgotten, SUMMARY_INPUT_MAX_CHARS);
  const instruction = [
    "You are compacting the middle of a coding-agent conversation. Produce a dense continuation summary, not a narrative.",
    "Preserve: the user's objective and constraints; completed actions; exact file paths and important content changes; commands and outcomes; errors and their causes; pending work; important decisions; and any facts needed to avoid repeating work.",
    "Omit filler, redundant tool output and exact timestamps. Use concise bullets. Do not call tools.",
    "",
    "Conversation items to condense:",
    serialized,
  ].join("\n");
  const originalItems = runtime.items;
  runtime.items = [runtime.provider.userMessage(instruction)];
  runtime.condensationInProgress = true;
  try {
    const digest = await modelAttemptWithStreamRetries("You are a precise context compaction engine. Return only the requested continuation summary.");
    accountUsage(digest.usage);
    return digest.replyText.trim() || deterministicSummary(forgotten);
  } catch (error) {
    journal("condenser_error", { error: String(error) });
    return deterministicSummary(forgotten);
  } finally {
    runtime.items = originalItems;
    runtime.condensationInProgress = false;
  }
}

function transcriptChars(): number {
  return JSON.stringify(runtime.items).length;
}

function shouldCondense(force: boolean): { needed: boolean; reason: string | null } {
  if (!runtime.cfg.condenser_enabled) return { needed: false, reason: null };
  if (force) return { needed: true, reason: "context_window" };
  const maxItems = Number(runtime.cfg.condenser_max_items || 240);
  if (runtime.items.length > maxItems) return { needed: true, reason: "events" };
  const maxTokens = Number(runtime.cfg.condenser_max_tokens || runtime.cfg.context_window || 0);
  if (maxTokens > 0 && Number(runtime.meta.last_context_tokens || 0) >= maxTokens) {
    return { needed: true, reason: "tokens" };
  }
  const maxChars = Number(runtime.cfg.condenser_max_chars || 0);
  if (maxChars > 0 && transcriptChars() >= maxChars) return { needed: true, reason: "chars" };
  return { needed: false, reason: null };
}

export async function maybeCondenseContext(force = false): Promise<boolean> {
  const trigger = shouldCondense(force);
  if (!trigger.needed || runtime.condensationInProgress) return false;
  const keepFirst = Math.max(0, Number(runtime.cfg.condenser_keep_first ?? 2));
  if (runtime.items.length <= keepFirst + 2) return false;

  const first = runtime.items.slice(0, keepFirst);
  const maxItems = Number(runtime.cfg.condenser_max_items || 240);
  const targetTotal = trigger.reason === "events"
    ? Math.max(keepFirst + 2, Math.floor(maxItems / 2))
    : Math.max(keepFirst + 2, Math.ceil(runtime.items.length / 2));
  const tailBudget = Math.max(1, targetTotal - keepFirst - 1);
  const requiredCut = runtime.items.length - tailBudget;
  const cut = safeCutIndex(runtime.items, requiredCut, keepFirst);
  if (cut === null || cut <= keepFirst || cut >= runtime.items.length) return false;

  const forgotten = runtime.items.slice(keepFirst, cut);
  const tail = runtime.items.slice(cut);
  const beforeCount = runtime.items.length;
  const beforeChars = transcriptChars();
  logLine(`condensing ${forgotten.length} context item(s) because the ${trigger.reason} limit was reached`);
  const summary = await summarizeWithModel(forgotten);
  const summaryText = [
    `[harness] context condensation ${Number(runtime.meta.condensations || 0) + 1}: ${forgotten.length} older item(s) were replaced by this summary because the ${trigger.reason} limit was reached.`,
    summary,
  ].join("\n");
  runtime.items = [...first, runtime.provider.harnessNote(summaryText), ...tail];
  runtime.meta.condensations = Number(runtime.meta.condensations || 0) + 1;
  runtime.meta.last_condensation_at = new Date().toISOString();
  writeTranscript();
  saveMeta();
  appendCondensationEvent({
    reason: trigger.reason,
    forgotten_items: forgotten.length,
    before_items: beforeCount,
    after_items: runtime.items.length,
    before_chars: beforeChars,
    after_chars: transcriptChars(),
    summary,
  });
  journal("condensation", {
    reason: trigger.reason,
    forgotten: forgotten.length,
    before_items: beforeCount,
    after_items: runtime.items.length,
  });
  return true;
}
