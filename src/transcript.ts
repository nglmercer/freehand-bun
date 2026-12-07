import fs from "node:fs";
import { transcriptPath } from "./constants";
import { runtime } from "./state";
import { journal, logLine, saveMeta, sha256, writeTranscript } from "./storage";
import type { JsonObject } from "./types";

export function validTranscript(value: any): value is { items: JsonObject[] } {
  return value && typeof value === "object" && Array.isArray(value.items);
}

export function adoptEditedTranscript(preserveCount: number | null): void {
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
    const appended = preserveCount === null ? [] : runtime.items.slice(preserveCount);
    runtime.items = [...parsed.items, ...appended];
    runtime.meta.transcript_sha = currentSha;
    journal("transcript_adopted", { turn: runtime.meta.turn, item_count: runtime.items.length });
  } catch (error) {
    runtime.queuedHarnessNotes.push(
      `[harness] transcript.json could not be parsed after an edit (${String(error)}); the previous in-memory transcript is still in use`,
    );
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
  runtime.meta.last_context_tokens = numbers.total;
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
  const missing = runtime.provider.unpairedToolCalls(runtime.items);
  for (const call of missing) {
    runtime.items.push(
      runtime.provider.toolResult(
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
