import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  eventsDir,
  fileEditorHistoryDir,
  harnessLogPath,
  journalPath,
  lastGoodPath,
  logDir,
  metaPath,
  outputsDir,
  sessionRoot,
  stateDir,
  terminalDir,
  transcriptPath,
} from "./constants";
import { runtime } from "./state";
import type { JsonObject } from "./types";

function chmodBestEffort(filePath: string, mode: number): void {
  try {
    fs.chmodSync(filePath, mode);
  } catch {}
}

function insideSession(filePath: string): boolean {
  const root = path.resolve(sessionRoot);
  const resolved = path.resolve(filePath);
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

export function ensureDirs(): void {
  for (const dir of [sessionRoot, logDir, outputsDir, stateDir, eventsDir, terminalDir, fileEditorHistoryDir]) {
    fs.mkdirSync(dir, { recursive: true });
    chmodBestEffort(dir, 0o700);
  }
}

export function sha256(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

export function atomicWrite(filePath: string, data: string | Buffer): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp`;
  let existingMode: number | null = null;
  try {
    existingMode = fs.statSync(filePath).mode & 0o777;
  } catch {}
  fs.writeFileSync(tmpPath, data);
  fs.renameSync(tmpPath, filePath);
  if (insideSession(filePath)) chmodBestEffort(filePath, 0o600);
  else if (existingMode !== null) chmodBestEffort(filePath, existingMode);
}

export function writeJsonAtomic(filePath: string, value: any): void {
  atomicWrite(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function readJson(filePath: string): any {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

export function appendLine(filePath: string, line: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, `${line}\n`);
  if (insideSession(filePath)) chmodBestEffort(filePath, 0o600);
}

export function journal(event: string, data: JsonObject = {}): void {
  appendLine(
    journalPath,
    JSON.stringify({ ts: new Date().toISOString(), event, ...data }),
  );
}

export function logLine(message: string): void {
  const line = `${new Date().toISOString()} ${message}`;
  appendLine(harnessLogPath, line);
  if (!runtime.jsonEvents) console.log(line);
}

export function transcriptText(value: JsonObject[]): string {
  return `${JSON.stringify({ items: value }, null, 2)}\n`;
}

export function writeTranscript(good = true): void {
  runtime.meta.transcript_edit_pending = runtime.editedPending;
  const text = transcriptText(runtime.items);
  atomicWrite(transcriptPath, text);
  runtime.savedLen = runtime.items.length;
  runtime.meta.transcript_sha = sha256(text);
  if (good && !runtime.editedPending) {
    atomicWrite(lastGoodPath, text);
  }
}

export function saveMeta(): void {
  writeJsonAtomic(metaPath, runtime.meta);
}
