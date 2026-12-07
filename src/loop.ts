import path from "node:path";
import { outputsDir, resultPath } from "./constants";
import { runBashTool } from "./bash";
import { callModel } from "./model";
import { runtime } from "./state";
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
} from "./types";
import { sleepSeconds } from "./utils";

export function finalResult(status: string, summary: string): void {
  runtime.meta.status = status;
  writeTranscript();
  saveMeta();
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
    saveMeta();

    let digest: Digest;
    try {
      digest = await callModel();
    } catch (error) {
      if (error instanceof ContextFullError) {
        finalResult("context_full", "");
        return;
      }
      if (
        error instanceof HttpError ||
        error instanceof NetworkError ||
        error instanceof StreamFailure ||
        error instanceof StreamInterrupted
      ) {
        const body = error instanceof HttpError || error instanceof StreamFailure ? String((error as any).body || error.message) : error.message;
        if (/usage_limit_reached|usage_limit_exceeded/i.test(body)) {
          finalResult("stopped_usage_limit", "Usage limit reached on the model provider.");
        } else {
          finalResult("error", `the model call failed: ${error.message}`);
        }
        return;
      }
      throw error;
    }

    runtime.editedPending = false;
    accountUsage(digest.usage);

    if (digest.refusal) {
      journal("refusal", { turn: runtime.meta.turn });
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
    if (digest.status === "incomplete") {
      runtime.queuedHarnessNotes.push(
        `[harness] the model response was cut off: ${JSON.stringify(digest.incompleteDetails || null)}`,
      );
    }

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
      let parsedArgs: JsonObject | null = null;
      let result = "";
      try {
        parsedArgs = JSON.parse(call.argumentsText || "{}");
      } catch (error) {
        result = `${call.name}: arguments are not valid JSON (${String(error)})`;
      }
      if (parsedArgs !== null) {
        try {
          if (call.name !== "bash") {
            result = `unknown tool ${call.name}`;
          } else {
            result = await runBashTool(parsedArgs, outputPath);
          }
        } catch (error) {
          result = `${call.name}: the tool call failed (${String(error)})`;
        }
      }
      runtime.items.push(runtime.provider.toolResult(call.callId, result));
      journal("tool_result", {
        turn: runtime.meta.turn,
        index: index + 1,
        output_path: outputPath,
        result_preview: result.slice(0, 1000),
      });
    }

    adoptEditedTranscript();
    flushHarnessNotes();
    appendStatusLine();
    writeTranscript();
    saveMeta();

    if (digest.calls.length === 0 && digest.status !== "incomplete") {
      finalResult("done", digest.replyText);
      return;
    }
  }
}
