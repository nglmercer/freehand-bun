import { lastErrorPath, resultPath, sessionRoot } from "./constants";
import { runLoop } from "./loop";
import { initializeFiles, initializeTaskAndTranscript } from "./session";
import { runtime } from "./state";
import { atomicWrite, ensureDirs, journal, logLine, saveMeta, writeTranscript } from "./storage";

function usageText(): string {
  return [
    "Usage:",
    "  freehand                 Run or resume the session in ./session",
    "  freehand <task>          Create session/task.md if needed, then run",
    "",
    "Set FREEHAND_SESSION to use another session directory.",
  ].join("\n");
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
    journal("error", { error: text });
    console.error(text);
    process.exitCode = 1;
  }
}

await main();


