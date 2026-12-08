import path from "node:path";
import { outputsDir, resultPath } from "./constants";
import { maybeCondenseContext } from "./condenser";
import { appendActionEvent, appendAssistantEvents, appendErrorEvent, appendEvent, appendObservationEvent } from "./events";
import { executeToolBatch, type PreparedToolCall } from "./executor";
import { callModel } from "./model";
import { runtime } from "./state";
import { closeAllTerminalSessions } from "./terminal";
import {
  accountUsage,
  adoptEditedTranscript,
  appendStatusLine,
  flushHarnessNotes,
} from "./transcript";
import { atomicWrite, journal, logLine, saveMeta, writeTranscript } from "./storage";
import {
  ContextFullError,
  HttpError,
  NetworkError,
  StreamFailure,
  StreamInterrupted,
  type Digest,
  type JsonObject,
  type ToolExecutionResult,
} from "./types";
import { sleepSeconds } from "./utils";

function executionStatusFor(status: string): string {
  return status === "error" || status === "context_full" || status === "stopped_usage_limit" ? "error" : "finished";
}

export function finalResult(status: string, summary: string): void {
  runtime.meta.status = status;
  runtime.meta.execution_status = executionStatusFor(status);
  runtime.meta.finished_at = new Date().toISOString();
  writeTranscript();
  saveMeta();
  closeAllTerminalSessions();
  appendEvent("ConversationFinishedEvent", "environment", {
    status,
    execution_status: runtime.meta.execution_status,
    summary,
    metrics: {
      turn: runtime.meta.turn,
      model_calls: runtime.meta.model_calls,
      input_tokens: runtime.meta.input_tokens,
      cached_input_tokens: runtime.meta.cached_input_tokens,
      output_tokens: runtime.meta.output_tokens,
      total_tokens: runtime.meta.total_tokens,
      cost_usd: runtime.meta.cost_usd,
      condensations: runtime.meta.condensations,
    },
  });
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
  if (status === "error" || status === "stopped_usage_limit") process.exitCode = 1;
}

function finishModelError(error: unknown): boolean {
  if (
    error instanceof HttpError ||
    error instanceof NetworkError ||
    error instanceof StreamFailure ||
    error instanceof StreamInterrupted
  ) {
    const body = error instanceof HttpError || error instanceof StreamFailure ? String((error as any).body || error.message) : error.message;
    appendErrorEvent(`the model call failed: ${error.message}`, {
      error_type: error.constructor.name,
      retryable: false,
    });
    if (/usage_limit_reached|usage_limit_exceeded/i.test(body)) {
      finalResult("stopped_usage_limit", "Usage limit reached on the model provider.");
    } else {
      finalResult("error", `the model call failed: ${error.message}`);
    }
    return true;
  }
  return false;
}

function invalidJsonResult(name: string, error: unknown): ToolExecutionResult {
  const text = `${name}: arguments are not valid JSON (${String(error)})`;
  return {
    text,
    isError: true,
    observation: { kind: "AgentError", tool_name: name, is_error: true, content: text },
  };
}

function finishConcurrencyError(): ToolExecutionResult {
  const text = "finish cannot be combined with other tool calls in the same response";
  return {
    text,
    isError: true,
    observation: { kind: "AgentError", tool_name: "finish", is_error: true, content: text },
  };
}

export async function runLoop(): Promise<void> {
  let emptyReplies = 0;
  while (true) {
    if (runtime.meta.turn >= Number(runtime.cfg.max_turns || 1000)) {
      finalResult("stopped_max_turns", "");
      return;
    }
    if (
      runtime.cfg.max_cost_usd !== null &&
      runtime.cfg.max_cost_usd !== undefined &&
      Number(runtime.meta.cost_usd || 0) >= Number(runtime.cfg.max_cost_usd)
    ) {
      finalResult("stopped_max_cost", "");
      return;
    }

    adoptEditedTranscript();
    flushHarnessNotes();
    runtime.meta.turn += 1;
    runtime.meta.execution_status = "running";
    saveMeta();

    let digest: Digest;
    try {
      digest = await callModel();
    } catch (error) {
      if (error instanceof ContextFullError) {
        const condensed = await maybeCondenseContext(true);
        if (condensed) continue;
        appendErrorEvent("the model context is full and could not be condensed", {
          error_type: "ContextFullError",
          retryable: false,
        });
        finalResult("context_full", "");
        return;
      }
      if (finishModelError(error)) return;
      throw error;
    }

    runtime.editedPending = false;
    accountUsage(digest.usage);

    if (digest.refusal) {
      journal("refusal", { turn: runtime.meta.turn });
      appendErrorEvent("the model refused the turn", { error_type: "refusal", retryable: false });
      finalResult(
        "stopped_refusal",
        "the model's safety classifier declined this turn; nothing from that response was kept or run",
      );
      return;
    }

    if (digest.calls.length === 0 && digest.replyText.trim().length === 0 && digest.status !== "incomplete") {
      emptyReplies += 1;
      writeTranscript();
      saveMeta();
      if (emptyReplies >= 3) {
        appendErrorEvent("the model returned no assistant text or tool calls in 3 consecutive responses", {
          error_type: "empty_response",
          retryable: false,
        });
        finalResult(
          "error",
          "the model returned no assistant text or tool calls in 3 consecutive responses; no final answer was received",
        );
        return;
      }
      logLine(`model returned no assistant text or tool calls; retrying in 0.2s (${emptyReplies}/2)`);
      await sleepSeconds(0.2);
      continue;
    }
    emptyReplies = 0;

    runtime.items.push(...digest.items);
    appendAssistantEvents(digest);
    if (digest.status === "incomplete") {
      runtime.queuedHarnessNotes.push(
        `[harness] the model response was cut off: ${JSON.stringify(digest.incompleteDetails || null)}`,
      );
    }
    if (digest.calls.length > 0) {
      writeTranscript();
      saveMeta();
    }

    const batch: PreparedToolCall[] = [];
    const skipped = new Map<number, ToolExecutionResult>();
    const executableIndexes: number[] = [];
    const actionEventIds = new Map<number, string>();
    for (let index = 0; index < digest.calls.length; index += 1) {
      const call = digest.calls[index];
      const outputPath = path.join(
        outputsDir,
        `t${String(runtime.meta.turn).padStart(3, "0")}_c${index + 1}.txt`,
      );
      journal("tool_call", {
        turn: runtime.meta.turn,
        index: index + 1,
        name: call.name,
        arguments: call.argumentsText,
      });
      let parsedArgs: JsonObject;
      try {
        const parsed = JSON.parse(call.argumentsText || "{}");
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("arguments must be a JSON object");
        parsedArgs = parsed;
      } catch (error) {
        skipped.set(index, invalidJsonResult(call.name, error));
        continue;
      }
      if (call.name === "finish" && digest.calls.length > 1) {
        skipped.set(index, finishConcurrencyError());
        continue;
      }
      const actionEvent = appendActionEvent(call, parsedArgs, runtime.meta.turn);
      actionEventIds.set(index, actionEvent.id);
      batch.push({ call, args: parsedArgs, outputPath });
      executableIndexes.push(index);
    }

    const batchResults = await executeToolBatch(batch);
    const results: ToolExecutionResult[] = digest.calls.map((_, index) => {
      const executablePosition = executableIndexes.indexOf(index);
      if (executablePosition !== -1) return batchResults[executablePosition];
      return skipped.get(index) || invalidJsonResult(digest.calls[index].name, new Error("tool call was not executed"));
    });

    let finishMessage: string | null = null;
    for (let index = 0; index < digest.calls.length; index += 1) {
      const call = digest.calls[index];
      const result = results[index];
      runtime.items.push(runtime.provider.toolResult(call.callId, result.text));
      const outputPath = path.join(
        outputsDir,
        `t${String(runtime.meta.turn).padStart(3, "0")}_c${index + 1}.txt`,
      );
      appendObservationEvent(call, {
        ...result,
        observation: {
          output_path: outputPath,
          ...(result.observation || { content: result.text }),
        },
      }, runtime.meta.turn, actionEventIds.get(index));
      journal("tool_result", {
        turn: runtime.meta.turn,
        index: index + 1,
        output_path: outputPath,
        result_preview: result.text.slice(0, 1000),
      });
      if (typeof result.finishMessage === "string" && !result.isError) finishMessage = result.finishMessage;
    }

    adoptEditedTranscript();
    flushHarnessNotes();
    appendStatusLine();
    writeTranscript();
    saveMeta();

    if (finishMessage !== null) {
      finalResult("finished", finishMessage);
      return;
    }
    if (digest.calls.length === 0 && digest.status !== "incomplete") {
      finalResult("done", digest.replyText);
      return;
    }
    await maybeCondenseContext(false);
  }
}
