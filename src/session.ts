import { randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  configPath,
  DEFAULT_CONFIG,
  DEFAULT_PROMPT,
  metaPath,
  promptPath,
  taskPath,
  transcriptPath,
} from "./constants";
import { promptText } from "./client";
import { contextBlock } from "./context";
import { appendEvent, appendUserMessageEvent, initializeEventLog } from "./events";
import { makeProvider } from "./providers";
import { runtime } from "./state";
import type { JsonObject } from "./types";
import { repairToolPairs, validTranscript } from "./transcript";
import {
  atomicWrite,
  ensureDirs,
  readJson,
  saveMeta,
  sha256,
  writeJsonAtomic,
  writeTranscript,
} from "./storage";

export function initializeFiles(): void {
  ensureDirs();
  runtime.jsonEvents = process.argv.includes("--json") || process.argv.includes("--jsonl");
  if (!fs.existsSync(configPath)) writeJsonAtomic(configPath, DEFAULT_CONFIG);
  if (!fs.existsSync(promptPath)) atomicWrite(promptPath, DEFAULT_PROMPT);

  let userConfig: JsonObject = {};
  try {
    userConfig = readJson(configPath);
  } catch (error) {
    throw new Error(`could not parse ${configPath}: ${String(error)}`);
  }
  runtime.cfg = { ...DEFAULT_CONFIG, ...userConfig };
  if (process.argv.includes("--no-project-instructions")) runtime.cfg.load_project_instructions = false;
  if (process.argv.includes("--no-project-skills")) runtime.cfg.load_project_skills = false;
  if (process.argv.includes("--no-context")) {
    runtime.cfg.include_environment_context = false;
    runtime.cfg.load_project_instructions = false;
    runtime.cfg.load_user_instructions = false;
    runtime.cfg.load_project_skills = false;
  }
  runtime.provider = makeProvider();
  initializeEventLog();
}

export function taskArguments(): string[] {
  const ignored = new Set([
    "--json",
    "--jsonl",
    "--headless",
    "--always-approve",
    "--yolo",
    "--no-context",
    "--no-project-instructions",
    "--no-project-skills",
  ]);
  return process.argv.slice(2).filter((arg) => !ignored.has(arg));
}

export function initializeTaskAndTranscript(): void {
  const cliTask = taskArguments().join(" ").trim();
  if (cliTask.length > 0) {
    if (!fs.existsSync(taskPath)) {
      atomicWrite(taskPath, `${cliTask}\n`);
    } else if (fs.readFileSync(taskPath, "utf8").trim() !== cliTask) {
      throw new Error(
        `${taskPath} already exists with different content; use a new FREEHAND_SESSION or edit the file manually`,
      );
    }
  }

  if (!fs.existsSync(taskPath)) {
    throw new Error(`missing ${taskPath}; create it or run: freehand <task>`);
  }
  const task = fs.readFileSync(taskPath, "utf8").trim();
  if (!task) throw new Error(`${taskPath} is empty`);

  const hadMeta = fs.existsSync(metaPath);
  if (hadMeta) {
    runtime.meta = readJson(metaPath);
  } else {
    runtime.meta = {
      turn: 0,
      model_calls: 0,
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      last_context_tokens: 0,
      cost_usd: 0,
      status: "running",
      execution_status: "running",
      condensations: 0,
      transcript_sha: "",
      transcript_edit_pending: false,
      transcript_edits: 0,
      session_id: randomUUID(),
      started_at: new Date().toISOString(),
    };
  }
  runtime.editedPending = Boolean(runtime.meta.transcript_edit_pending);
  runtime.meta.session_id ||= randomUUID();
  runtime.meta.started_at ||= new Date().toISOString();

  if (fs.existsSync(transcriptPath)) {
    const parsed = readJson(transcriptPath);
    if (!validTranscript(parsed)) throw new Error(`${transcriptPath} is not a valid transcript`);
    runtime.items = parsed.items;
    runtime.meta.transcript_sha = sha256(fs.readFileSync(transcriptPath, "utf8"));
    runtime.savedLen = runtime.items.length;
  } else {
    const initialTask = `${contextBlock()}${task}`;
    runtime.items = [runtime.provider.userMessage(initialTask)];
    appendEvent("SystemPromptEvent", "system", { system_prompt: promptText() });
    appendUserMessageEvent(initialTask);
    writeTranscript();
  }

  if (hadMeta) repairToolPairs();
  writeTranscript();
  saveMeta();
}
