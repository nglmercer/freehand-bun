import { lastErrorPath, resultPath, sessionRoot } from "./constants";
import { appendEvent } from "./events";
import { runLoop } from "./loop";
import { initializeFiles, initializeTaskAndTranscript } from "./session";
import { runtime } from "./state";
import { atomicWrite, ensureDirs, journal, logLine, saveMeta, writeTranscript } from "./storage";
import { closeAllTerminalSessions } from "./terminal";

function usageText(): string {
  return [
    "Usage:",
    "  freehand                 Run or resume the session in ./session",
    "  freehand <task>          Create session/task.md if needed, then run",
    "",
    "Set FREEHAND_SESSION to use another session directory.",
    "",
    "Options:",
    "  --json, --jsonl             Stream durable events as JSON lines",
    "  --no-context                Disable environment/project context injection",
    "  --no-project-instructions   Do not load AGENTS.md/CLAUDE.md",
    "  --no-project-skills         Do not list project skills",
    "  --help                      Show this help",
  ].join("\n");
}

function installCancellationHandlers(): void {
  let cancelling = false;
  const cancel = (signal: string): void => {
    if (cancelling) process.exit(signal === "SIGTERM" ? 143 : 130);
    cancelling = true;
    try {
      runtime.meta.status = "stopped_cancelled";
      runtime.meta.execution_status = "paused";
      runtime.meta.finished_at = new Date().toISOString();
      writeTranscript(false);
      saveMeta();
      appendEvent("ConversationPausedEvent", "environment", {
        signal,
        status: "stopped_cancelled",
        execution_status: "paused",
      });
      atomicWrite(resultPath, `# FreeHand result\n\nStatus: \`stopped_cancelled\`\n\nThe run was interrupted by ${signal}. The session can be resumed, but terminal processes from the interrupted process are not preserved.\n`);
      journal("cancelled", { signal });
    } catch {}
    try {
      closeAllTerminalSessions();
    } catch {}
    process.exit(signal === "SIGTERM" ? 143 : 130);
  };
  process.on("SIGINT", () => cancel("SIGINT"));
  process.on("SIGTERM", () => cancel("SIGTERM"));
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    console.log(usageText());
    return;
  }

  ensureDirs();
  try {
    initializeFiles();
    initializeTaskAndTranscript();
    installCancellationHandlers();

    const keyRequired = runtime.cfg.provider !== "kilo-free";
    if (keyRequired && runtime.cfg.api_key_env && !process.env[String(runtime.cfg.api_key_env)]) {
      throw new Error(`missing API key environment variable ${runtime.cfg.api_key_env}`);
    }

    journal("session_start", {
      session_id: runtime.meta.session_id,
      provider: runtime.cfg.provider,
      model: runtime.cfg.model,
      resumed: runtime.meta.turn > 0,
    });
    logLine(`session ${runtime.meta.session_id} started in ${sessionRoot}`);
    if (runtime.cfg.provider === "kilo-free") {
      logLine("kilo-free uses anonymous free routing (200 requests/hour per IP); do not submit personal or confidential data");
    }
    await runLoop();
  } catch (error) {
    const text = error instanceof Error ? error.stack || error.message : String(error);
    atomicWrite(lastErrorPath, `${text}\n`);
    if (runtime.meta) {
      runtime.meta.status = "error";
      try {
        if (runtime.items.length > 0) writeTranscript(false);
        saveMeta();
      } catch {}
    }
    try {
      atomicWrite(resultPath, `# FreeHand result\n\nStatus: \`error\`\n\n${text}\n`);
    } catch {}
    try {
      closeAllTerminalSessions();
    } catch {}
    journal("error", { error: text });
    console.error(text);
    process.exitCode = 1;
  }
}

await main();


