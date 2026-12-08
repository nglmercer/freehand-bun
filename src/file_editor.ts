import fs from "node:fs";
import path from "node:path";
import { fileEditorHistoryDir } from "./constants";
import { runtime } from "./state";
import { atomicWrite, sha256 } from "./storage";
import type { JsonObject, ToolExecutionResult } from "./types";

const TEXT_TRUNCATED_NOTICE =
  "<response clipped><NOTE>Due to the max output limit, only part of this file has been shown to you. You should retry this tool after you have searched inside the file with `grep -n` in order to find the line numbers of what you are looking for.</NOTE>";
const DIRECTORY_TRUNCATED_NOTICE =
  "<response clipped><NOTE>Due to the max output limit, only part of this directory has been shown to you. You should use `ls -la` instead to view large directories incrementally.</NOTE>";
const SNIPPET_CONTEXT_WINDOW = 4;
const MAX_FILE_SIZE = 10 * 1024 * 1024;
const MAX_HISTORY_PER_FILE = 10;

function maxChars(): number {
  return Number(runtime.cfg.file_editor_max_chars || 16000);
}

function truncateText(text: string, notice: string): string {
  const limit = maxChars();
  if (text.length <= limit) return text;
  return `${text.slice(0, Math.max(0, limit - notice.length))}${notice}`;
}

function errorResult(text: string, command: string, filePath?: string): ToolExecutionResult {
  return {
    text: `[error] ${text}`,
    isError: true,
    observation: { kind: "FileEditorObservation", command, path: filePath || null, is_error: true, content: text },
  };
}

function okResult(text: string, command: string, filePath: string, extra: JsonObject = {}): ToolExecutionResult {
  return {
    text,
    observation: {
      kind: "FileEditorObservation",
      command,
      path: filePath,
      is_error: false,
      content: text,
      ...extra,
    },
  };
}

function absolutePath(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return path.isAbsolute(value) ? path.normalize(value) : null;
}

function validateTextFile(filePath: string): string | null {
  if (!fs.existsSync(filePath)) return `File does not exist: ${filePath}`;
  if (!fs.statSync(filePath).isFile()) return `Path is not a file: ${filePath}`;
  const size = fs.statSync(filePath).size;
  if (size > MAX_FILE_SIZE) return `File is too large (${(size / 1024 / 1024).toFixed(1)}MB). Maximum allowed size is 10MB.`;
  const fd = fs.openSync(filePath, "r");
  try {
    const sample = Buffer.alloc(Math.min(8192, size));
    fs.readSync(fd, sample, 0, sample.length, 0);
    if (sample.includes(0)) return "File appears to be binary and cannot be read or edited by this tool.";
  } finally {
    fs.closeSync(fd);
  }
  return null;
}

function usesCrlf(filePath: string): boolean {
  try {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return false;
    const fd = fs.openSync(filePath, "r");
    try {
      const sample = Buffer.alloc(8192);
      const bytes = fs.readSync(fd, sample, 0, sample.length, 0);
      const firstLine = sample.subarray(0, bytes).toString("utf8").split("\n", 1)[0];
      return firstLine.endsWith("\r");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return false;
  }
}

function writeFile(filePath: string, content: string): void {
  const target = fs.existsSync(filePath) && fs.lstatSync(filePath).isSymbolicLink()
    ? fs.realpathSync(filePath)
    : filePath;
  atomicWrite(target, usesCrlf(target) ? content.replace(/\n/g, "\r\n") : content);
}

function historyKey(filePath: string): string {
  return sha256(filePath);
}

function historyMetaPath(filePath: string): string {
  return path.join(fileEditorHistoryDir, `${historyKey(filePath)}.json`);
}

function historyContentPath(filePath: string, counter: number): string {
  return path.join(fileEditorHistoryDir, `${historyKey(filePath)}.${counter}`);
}

function readHistoryMeta(filePath: string): { entries: number[]; counter: number } {
  try {
    const parsed = JSON.parse(fs.readFileSync(historyMetaPath(filePath), "utf8"));
    return { entries: Array.isArray(parsed.entries) ? parsed.entries : [], counter: Number(parsed.counter || 0) };
  } catch {
    return { entries: [], counter: 0 };
  }
}

function writeHistoryMeta(filePath: string, meta: { entries: number[]; counter: number }): void {
  atomicWrite(historyMetaPath(filePath), `${JSON.stringify(meta)}\n`);
}

function addHistory(filePath: string, content: string): void {
  fs.mkdirSync(fileEditorHistoryDir, { recursive: true });
  const meta = readHistoryMeta(filePath);
  const counter = meta.counter;
  atomicWrite(historyContentPath(filePath, counter), content);
  meta.entries.push(counter);
  meta.counter += 1;
  while (meta.entries.length > MAX_HISTORY_PER_FILE) {
    const old = meta.entries.shift();
    if (old !== undefined) {
      try {
        fs.unlinkSync(historyContentPath(filePath, old));
      } catch {}
    }
  }
  writeHistoryMeta(filePath, meta);
}

function popHistory(filePath: string): string | null {
  const meta = readHistoryMeta(filePath);
  const counter = meta.entries.pop();
  if (counter === undefined) return null;
  let content: string | null = null;
  try {
    content = fs.readFileSync(historyContentPath(filePath, counter), "utf8");
    fs.unlinkSync(historyContentPath(filePath, counter));
  } catch {}
  writeHistoryMeta(filePath, meta);
  return content;
}

function numberedOutput(content: string, description: string, startLine = 1): string {
  const truncated = truncateText(content, TEXT_TRUNCATED_NOTICE);
  const lines = truncated.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const numbered = lines.map((line, index) => `${String(index + startLine).padStart(6)}\t${line}`).join("\n");
  return `Here's the result of running \`cat -n\` on ${description}:\n${numbered ? `${numbered}\n` : ""}`;
}

function normalizeLines(content: string): string {
  return content.replace(/\r\n/g, "\n");
}

function occurrenceStarts(text: string, needle: string): number[] {
  if (needle.length === 0) return [];
  const starts: number[] = [];
  let index = text.indexOf(needle);
  while (index !== -1) {
    starts.push(index);
    index = text.indexOf(needle, index + 1);
  }
  return starts;
}

function viewDirectory(dirPath: string): ToolExecutionResult {
  const rows: string[] = [dirPath];
  let hiddenCount = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.name.startsWith(".")) {
      hiddenCount += 1;
      continue;
    }
    const full = path.join(dirPath, entry.name);
    rows.push(entry.isDirectory() ? `${full}/` : full);
    if (entry.isDirectory()) {
      try {
        for (const child of fs.readdirSync(full, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          if (!child.name.startsWith(".")) {
            const childPath = path.join(full, child.name);
            rows.push(child.isDirectory() ? `${childPath}/` : childPath);
          }
        }
      } catch {}
    }
  }
  let text = `Here's the files and directories up to 2 levels deep in ${dirPath}, excluding hidden items:\n${rows.join("\n")}`;
  if (hiddenCount > 0) text += `\n${hiddenCount} hidden files/directories in this directory are excluded. You can use 'ls -la ${dirPath}' to see them.`;
  return okResult(truncateText(text, DIRECTORY_TRUNCATED_NOTICE), "view", dirPath, { prev_exist: true });
}

function lineRange(content: string, start: number, end: number): string {
  const lines = normalizeLines(content).split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.slice(start - 1, end).join("\n");
}

function countLines(content: string): number {
  if (content.length === 0) return 0;
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.length;
}

function viewFile(filePath: string, viewRange: unknown): ToolExecutionResult {
  const validation = validateTextFile(filePath);
  if (validation) return errorResult(validation, "view", filePath);
  const content = normalizeLines(fs.readFileSync(filePath, "utf8"));
  const numLines = countLines(content);
  if (viewRange === undefined || viewRange === null) {
    return okResult(numberedOutput(content, filePath), "view", filePath, { prev_exist: true });
  }
  if (!Array.isArray(viewRange) || viewRange.length !== 2 || !viewRange.every((value) => Number.isInteger(value))) {
    return errorResult("view_range should be a list of two integers.", "view", filePath);
  }
  let [startLine, endLine] = viewRange as number[];
  if (startLine < 1 || startLine > Math.max(1, numLines)) {
    return errorResult(`view_range first element ${startLine} should be within the file line range [1, ${numLines}].`, "view", filePath);
  }
  let warning = "";
  if (endLine === -1) endLine = numLines;
  else if (endLine > numLines) {
    warning = `NOTE: We only show up to ${numLines} since there're only ${numLines} lines in this file.\n`;
    endLine = numLines;
  }
  if (endLine < startLine) return errorResult("view_range end should be greater than or equal to its start.", "view", filePath);
  const text = warning + numberedOutput(lineRange(content, startLine, endLine), filePath, startLine);
  return okResult(text, "view", filePath, { prev_exist: true });
}

function replaceString(filePath: string, oldValue: unknown, newValue: unknown): ToolExecutionResult {
  if (typeof oldValue !== "string") return errorResult("old_str is required for str_replace.", "str_replace", filePath);
  if (typeof newValue !== "string") return errorResult("new_str is required for str_replace.", "str_replace", filePath);
  if (oldValue === newValue) return errorResult("new_str and old_str must be different.", "str_replace", filePath);
  const validation = validateTextFile(filePath);
  if (validation) return errorResult(validation, "str_replace", filePath);
  const content = normalizeLines(fs.readFileSync(filePath, "utf8"));
  let needle = oldValue;
  let starts = occurrenceStarts(content, needle);
  if (starts.length === 0 && needle.trim() !== needle) {
    needle = needle.trim();
    starts = occurrenceStarts(content, needle);
  }
  if (starts.length === 0) return errorResult(`No replacement was performed, old_str \`${oldValue}\` did not appear verbatim in ${filePath}.`, "str_replace", filePath);
  if (starts.length > 1) {
    const lines = starts.map((start) => content.slice(0, start).split("\n").length).sort((a, b) => a - b);
    return errorResult(`No replacement was performed. Multiple occurrences of old_str \`${oldValue}\` in lines ${lines.join(", ")}. Please ensure it is unique.`, "str_replace", filePath);
  }
  const start = starts[0];
  const replacementLine = content.slice(0, start).split("\n").length;
  const updated = `${content.slice(0, start)}${newValue}${content.slice(start + needle.length)}`;
  writeFile(filePath, updated);
  addHistory(filePath, content);
  const snippetStart = Math.max(1, replacementLine - SNIPPET_CONTEXT_WINDOW);
  const snippetEnd = replacementLine + SNIPPET_CONTEXT_WINDOW + newValue.split("\n").length;
  const snippet = lineRange(updated, snippetStart, snippetEnd);
  const text = `The file ${filePath} has been edited. ${numberedOutput(snippet, `a snippet of ${filePath}`, snippetStart)}Review the changes and make sure they are as expected. Edit the file again if necessary.`;
  return okResult(text, "str_replace", filePath, { prev_exist: true, old_content: content, new_content: updated });
}

function insertString(filePath: string, insertLineValue: unknown, newValue: unknown): ToolExecutionResult {
  if (!Number.isInteger(insertLineValue)) return errorResult("insert_line is required for insert.", "insert", filePath);
  if (typeof newValue !== "string") return errorResult("new_str is required for insert.", "insert", filePath);
  const insertLine = Number(insertLineValue);
  const validation = validateTextFile(filePath);
  if (validation) return errorResult(validation, "insert", filePath);
  const content = normalizeLines(fs.readFileSync(filePath, "utf8"));
  const physicalLines: string[] = [];
  let lineStart = 0;
  while (lineStart < content.length) {
    const newline = content.indexOf("\n", lineStart);
    if (newline === -1) {
      physicalLines.push(content.slice(lineStart));
      break;
    }
    physicalLines.push(content.slice(lineStart, newline + 1));
    lineStart = newline + 1;
  }
  const numLines = physicalLines.length;
  if (insertLine < 0 || insertLine > numLines) {
    return errorResult(`insert_line should be within the range [0, ${numLines}].`, "insert", filePath);
  }
  const before = physicalLines.slice(0, insertLine);
  if (before.length > 0 && !before.at(-1)!.endsWith("\n")) before[before.length - 1] += "\n";
  const inserted = newValue.split("\n").map((line) => `${line}\n`);
  const after = physicalLines.slice(insertLine);
  const updated = [...before, ...inserted, ...after].join("");
  writeFile(filePath, updated);
  addHistory(filePath, content);
  const snippetStart = Math.max(1, insertLine - SNIPPET_CONTEXT_WINDOW + 1);
  const snippetEnd = Math.min(numLines + inserted.length, insertLine + SNIPPET_CONTEXT_WINDOW + inserted.length);
  const snippet = lineRange(updated, snippetStart, snippetEnd);
  const text = `The file ${filePath} has been edited. ${numberedOutput(snippet, "a snippet of the edited file", snippetStart)}Review the changes and make sure they are as expected (correct indentation, no duplicate lines, etc). Edit the file again if necessary.`;
  return okResult(text, "insert", filePath, { prev_exist: true, old_content: content, new_content: updated });
}

function undoEdit(filePath: string): ToolExecutionResult {
  const validation = validateTextFile(filePath);
  if (validation) return errorResult(validation, "undo_edit", filePath);
  const current = normalizeLines(fs.readFileSync(filePath, "utf8"));
  const previous = popHistory(filePath);
  if (previous === null) return errorResult(`No edit history found for ${filePath}.`, "undo_edit", filePath);
  writeFile(filePath, previous);
  const text = `Last edit to ${filePath} undone successfully. ${numberedOutput(previous, filePath)}`;
  return okResult(text, "undo_edit", filePath, { prev_exist: true, old_content: current, new_content: previous });
}

export async function runFileEditorTool(args: JsonObject): Promise<ToolExecutionResult> {
  const command = String(args.command || "");
  const filePath = absolutePath(args.path);
  if (!filePath) return errorResult("path must be an absolute path string.", command || "unknown");
  try {
    if (command === "view") {
      if (!fs.existsSync(filePath)) return errorResult(`Path does not exist: ${filePath}`, command, filePath);
      if (fs.statSync(filePath).isDirectory()) {
        if (args.view_range !== undefined && args.view_range !== null) {
          return errorResult("view_range is not allowed when path points to a directory.", command, filePath);
        }
        return viewDirectory(filePath);
      }
      return viewFile(filePath, args.view_range);
    }
    if (command === "create") {
      if (typeof args.file_text !== "string") return errorResult("file_text is required for create.", command, filePath);
      if (fs.existsSync(filePath)) return errorResult(`File already exists at: ${filePath}. Use str_replace or view instead.`, command, filePath);
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      writeFile(filePath, args.file_text);
      addHistory(filePath, args.file_text);
      return okResult(`File created successfully at: ${filePath}`, command, filePath, { prev_exist: false, new_content: args.file_text });
    }
    if (command === "str_replace") return replaceString(filePath, args.old_str, args.new_str);
    if (command === "insert") return insertString(filePath, args.insert_line, args.new_str);
    if (command === "undo_edit") return undoEdit(filePath);
    return errorResult(`Unrecognized command ${command}. Allowed commands: view, create, str_replace, insert, undo_edit.`, command || "unknown", filePath);
  } catch (error) {
    return errorResult(`file_editor failed: ${String(error)}`, command || "unknown", filePath);
  }
}

export function fileEditorResources(args: JsonObject): string[] {
  const filePath = absolutePath(args.path);
  return filePath ? [`file:${filePath}`] : ["file:unknown"];
}
