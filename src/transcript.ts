import fs from "node:fs";
import { transcriptPath } from "./constants";
import { runtime } from "./state";
import { journal, logLine, sha256 } from "./storage";
import type { JsonObject } from "./types";

export function validTranscript(value: any): value is { items: JsonObject[] } {
  return value && typeof value === "object" && Array.isArray(value.items);
}

export function adoptEditedTranscript(): void {
  if (!fs.existsSync(transcriptPath)) return;
  let currentText: string;
  try {
    currentText = fs.readFileSync(transcriptPath, "utf8");
  } catch {
    return;
  }
  const currentSha = sha256(currentText);
  if (currentSha === runtime.meta.transcript_sha) return;

  try {
    const parsed = JSON.parse(currentText);
    if (!validTranscript(parsed)) throw new Error("transcript.items must be an array");
    if (!parsed.items.every((item) => item && typeof item === "object" && !Array.isArray(item))) {
      throw new Error("transcript.items must contain only objects");
    }
    const tail = runtime.items.slice(runtime.savedLen);
    const before = runtime.savedLen;
    runtime.items = [...parsed.items, ...tail];
    runtime.meta.transcript_sha = currentSha;
    runtime.editedPending = true;
    runtime.meta.transcript_edits = Number(runtime.meta.transcript_edits || 0) + 1;
    const kept = tail.length > 0 ? `; kept ${tail.length} newer item(s)` : "";
    runtime.queuedHarnessNotes.push(
      `[harness] loaded your edited transcript.json (${before} -> ${parsed.items.length} items${kept}).`,
    );
    journal("transcript_edit", {
      turn: runtime.meta.turn,
      before,
      edited: parsed.items.length,
      kept_newer: tail.length,
    });
  } catch (error) {
    runtime.queuedHarnessNotes.push(
      `[harness] transcript.json was edited but could not be loaded (${String(error)}); the previous transcript is used.`,
    );
    runtime.meta.transcript_sha = currentSha;
    journal("transcript_edit_rejected", { turn: runtime.meta.turn, error: String(error) });
  }
}

export function flushHarnessNotes(): void {
  if (runtime.queuedHarnessNotes.length === 0) return;
  runtime.items.push(runtime.provider.harnessNote(runtime.queuedHarnessNotes.join("\n")));
  runtime.queuedHarnessNotes = [];
}

export function usageNumbers(usage: JsonObject | null): { input: number; cached: number; output: number; total: number } {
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

export function accountUsage(usage: JsonObject | null): void {
  const numbers = usageNumbers(usage);
  runtime.meta.input_tokens += numbers.input;
  runtime.meta.cached_input_tokens += numbers.cached;
  runtime.meta.output_tokens += numbers.output;
  runtime.meta.total_tokens += numbers.total;
  runtime.meta.model_calls = Number(runtime.meta.model_calls || 0) + 1;
  const reportedCost = usage?.cost_usd ?? usage?.cost;
  if (typeof reportedCost === "number" && Number.isFinite(reportedCost)) {
    runtime.meta.cost_usd = Number(runtime.meta.cost_usd || 0) + reportedCost;
  }
  runtime.meta.last_context_tokens = numbers.input;
}

export function elapsedMinutes(): number {
  return (Date.now() - Date.parse(runtime.meta.started_at)) / 60000;
}

export function appendStatusLine(): void {
  if (!runtime.cfg.status_line) return;
  const line =
    `[harness] turn ${runtime.meta.turn} | context ${runtime.meta.last_context_tokens} tokens | ` +
    `total in ${runtime.meta.input_tokens} (cached ${runtime.meta.cached_input_tokens}) out ${runtime.meta.output_tokens} | ` +
    `$${Number(runtime.meta.cost_usd || 0).toFixed(4)} | ${elapsedMinutes().toFixed(1)} min elapsed`;
  runtime.items.push(runtime.provider.harnessNote(line));
}

export function repairToolPairs(): void {
  const added = runtime.provider.repairToolPairs(
    runtime.items,
    "[harness] this tool call has no result: the agent process stopped before it returned",
  );
  if (added > 0) {
    runtime.queuedHarnessNotes.push(
      `[harness] ${added} tool call(s) had no result because the agent process stopped before they returned; each got an error result. Re-run them if still needed.`,
    );
    journal("crash_resume_repair", { repaired: added });
    logLine(`repaired ${added} unpaired tool call(s) after crash resume`);
  }
}
