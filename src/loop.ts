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
import { ContextFullError, type Digest, type JsonObject } from "./types";

export function finalResult(status: string, summary: string): void {
  runtime.meta.status = status;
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

export async function runLoop(): Promise<void> {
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

    adoptEditedTranscript(null);
    flushHarnessNotes();
    writeTranscript();
    runtime.meta.turn += 1;
    saveMeta();

    const turnStartLen = runtime.items.length;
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
    runtime.items.push(...digest.items);

    if (digest.refusal) {
      finalResult("stopped_refusal", digest.replyText);
      return;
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
      runtime.items.push(runtime.provider.toolResult(call.callId, result));
      journal("tool_result", {
        turn: runtime.meta.turn,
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
