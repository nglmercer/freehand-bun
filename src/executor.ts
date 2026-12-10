import path from "node:path";
import { runBashTool } from "./bash";
import { runFileEditorTool, fileEditorResources } from "./file_editor";
import { runtime } from "./state";
import { runTaskTrackerTool } from "./task_tracker";
import { runTerminalTool } from "./terminal";
import type { JsonObject, ToolCall, ToolExecutionResult } from "./types";

class Mutex {
  private locked = false;
  private waiters: Array<() => void> = [];

  async acquire(): Promise<void> {
    if (this.locked) {
      await new Promise<void>((resolve) => this.waiters.push(resolve));
    }
    this.locked = true;
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) next();
    else this.locked = false;
  }
}

const locks = new Map<string, Mutex>();

function mutexFor(key: string): Mutex {
  let mutex = locks.get(key);
  if (!mutex) {
    mutex = new Mutex();
    locks.set(key, mutex);
  }
  return mutex;
}

async function withResources<T>(resources: string[], fn: () => Promise<T>): Promise<T> {
  const keys = [...new Set(resources)].sort();
  const acquired: Mutex[] = [];
  try {
    for (const key of keys) {
      const mutex = mutexFor(key);
      await mutex.acquire();
      acquired.push(mutex);
    }
    return await fn();
  } finally {
    for (const mutex of acquired.reverse()) mutex.release();
  }
}

export function toolResources(call: ToolCall, args: JsonObject): string[] {
  if (call.name === "file_editor") return fileEditorResources(args);
  if (call.name === "task_tracker") return ["task-tracker"];
  if (call.name === "terminal" && (args.is_input === true || args.command === "")) return ["terminal-control"];
  return [];
}

export async function executeTool(call: ToolCall, args: JsonObject, outputPath: string): Promise<ToolExecutionResult> {
  try {
    if (runtime.cfg.tool_profile === "bash-only" && call.name !== "bash") {
      return { text:"This tool is not available in the bash-only profile",isError:true };
    }
    if (call.name === "terminal") return await runTerminalTool(args, outputPath);
    if (call.name === "bash") {
      // Explicit bash-only profile and compatibility with older sessions.
      const text = await runBashTool(args, outputPath);
      return {
        text,
        observation: { kind: "TerminalObservation", command: args.command || null, legacy_bash: true, content: text },
      };
    }
    if (call.name === "file_editor") return await runFileEditorTool(args);
    if (call.name === "task_tracker") return await runTaskTrackerTool(args);
    if (call.name === "finish") {
      const message = typeof args.message === "string" ? args.message : "";
      return {
        text: message || "finish called without a message",
        finishMessage: message,
        observation: { kind: "FinishObservation", content: message, is_error: false },
      };
    }
    return {
      text: `unknown tool ${call.name}`,
      isError: true,
      observation: { kind: "AgentError", tool_name: call.name, is_error: true, content: `unknown tool ${call.name}` },
    };
  } catch (error) {
    return {
      text: `${call.name}: the tool call failed (${String(error)})`,
      isError: true,
      observation: { kind: "AgentError", tool_name: call.name, is_error: true, content: String(error) },
    };
  }
}

export type PreparedToolCall = {
  call: ToolCall;
  args: JsonObject;
  outputPath: string;
};

export async function executeToolBatch(calls: PreparedToolCall[]): Promise<ToolExecutionResult[]> {
  const executeOne = async (prepared: PreparedToolCall): Promise<ToolExecutionResult> =>
    withResources(toolResources(prepared.call, prepared.args), () =>
      executeTool(prepared.call, prepared.args, path.resolve(prepared.outputPath)),
    );

  if (!runtime.cfg.parallel_tool_calls || calls.length <= 1) {
    const results: ToolExecutionResult[] = [];
    for (const prepared of calls) results.push(await executeOne(prepared));
    return results;
  }
  return Promise.all(calls.map(executeOne));
}
