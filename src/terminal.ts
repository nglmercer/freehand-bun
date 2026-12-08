import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { filteredEnvironment } from "./env";
import { readOutputFile, truncateMiddle } from "./bash";
import { terminalDir } from "./constants";
import { runtime } from "./state";
import type { JsonObject, ToolExecutionResult } from "./types";
import { sleepSeconds } from "./utils";

type Backend = "pty" | "pipe" | "cmd";

type ActiveCommand = {
  id: string;
  command: string;
  startOffset: number;
  lastReportedOffset: number;
  startSeq: number;
  startedAt: number;
};

type TerminalShell = {
  id: number;
  backend: Backend;
  proc: any;
  stdin: any;
  logPath: string;
  statusPath: string;
  cwdPath: string;
  bytes: number;
  outputTruncated: boolean;
  busy: boolean;
  dead: boolean;
  ready: boolean;
  active: ActiveCommand | null;
  lastCompleted: { active: ActiveCommand; status: number; completedAt: number } | null;
  createdAt: number;
};

const shells: TerminalShell[] = [];
let shellCounter = 0;
let lastInteractiveShell: TerminalShell | null = null;

const SPECIAL_KEYS: Record<string, string> = {
  ENTER: "\n",
  TAB: "\t",
  BS: "\x7f",
  ESC: "\x1b",
  UP: "\x1b[A",
  DOWN: "\x1b[B",
  RIGHT: "\x1b[C",
  LEFT: "\x1b[D",
  HOME: "\x1b[H",
  END: "\x1b[F",
  PGUP: "\x1b[5~",
  PGDN: "\x1b[6~",
};

function ctrlKey(name: string): string | null {
  if (!/^C-[A-Z]$/.test(name)) return null;
  return String.fromCharCode(name.charCodeAt(2) - 64);
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

function writeInput(shell: TerminalShell, text: string): void {
  shell.stdin.write(text);
  shell.stdin.flush();
}

function appendShellBytes(shell: TerminalShell, chunk: Uint8Array): void {
  let buffer = Buffer.from(chunk);
  const configuredMax = Number(runtime.cfg.terminal_max_output_bytes || 16_000_000);
  const maxBytes = Number.isFinite(configuredMax) ? Math.max(4096, configuredMax) : 16_000_000;
  if (shell.bytes + buffer.length > maxBytes) {
    const allowed = Math.max(0, maxBytes - shell.bytes);
    if (allowed === 0) return;
    buffer = buffer.subarray(0, allowed);
  }
  fs.appendFileSync(shell.logPath, buffer);
  shell.bytes += buffer.length;
  if (!shell.outputTruncated && shell.bytes >= maxBytes) {
    const marker = Buffer.from(`\n…[terminal output truncated at ${maxBytes} bytes; later output is not retained]…\n`);
    fs.appendFileSync(shell.logPath, marker);
    shell.bytes += marker.length;
    shell.outputTruncated = true;
  }
}

async function readStreamToLog(shell: TerminalShell, stream: any): Promise<void> {
  if (!stream) return;
  try {
    for await (const chunk of stream) appendShellBytes(shell, chunk);
  } catch {
    shell.dead = true;
  }
}

function processExited(shell: TerminalShell): boolean {
  return shell.dead || shell.proc.exitCode !== null && shell.proc.exitCode !== undefined;
}

async function copyRange(source: string, start: number, end: number, destination: string): Promise<void> {
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  if (end <= start) {
    fs.writeFileSync(destination, "");
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const input = fs.createReadStream(source, { start, end: end - 1 });
    const output = fs.createWriteStream(destination);
    input.on("error", reject);
    output.on("error", reject);
    output.on("finish", () => resolve());
    input.pipe(output);
  });
}

async function waitForCondition(condition: () => boolean, timeoutMs: number, intervalMs = 25): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (condition()) return true;
    await sleepSeconds(intervalMs / 1000);
  }
  return condition();
}

function readStatus(shell: TerminalShell): string {
  try {
    return fs.existsSync(shell.statusPath) ? fs.readFileSync(shell.statusPath, "utf8") : "";
  } catch {
    return "";
  }
}

function latestCwd(shell: TerminalShell): string | null {
  try {
    if (!fs.existsSync(shell.cwdPath)) return null;
    const lines = fs.readFileSync(shell.cwdPath, "utf8").trimEnd().split("\n").filter(Boolean);
    for (let index = lines.length - 1; index >= 0; index -= 1) {
      const match = /^__FREEHAND_CWD_(.*)__$/.exec(lines[index]);
      if (match) return match[1];
    }
  } catch {}
  return null;
}

function latestStatusSeq(shell: TerminalShell): number {
  let latest = 0;
  for (const match of readStatus(shell).matchAll(/^__FREEHAND_AUTO_(\d+)_\d+__$/gm)) {
    latest = Math.max(latest, Number(match[1]));
  }
  return latest;
}

function completionStatus(shell: TerminalShell, active: ActiveCommand): number | null {
  if (shell.backend === "pty") {
    let result: number | null = null;
    for (const match of readStatus(shell).matchAll(/^__FREEHAND_AUTO_(\d+)_(\d+)__$/gm)) {
      if (Number(match[1]) > active.startSeq) result = Number(match[2]);
    }
    return result;
  }
  const escaped = active.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = new RegExp(`^__FREEHAND_DONE_${escaped}_(\\d+)__$`, "m").exec(readStatus(shell));
  return match ? Number(match[1]) : null;
}

function closeShell(shell: TerminalShell): void {
  shell.dead = true;
  try {
    writeInput(shell, "exit\n");
  } catch {}
  try {
    if (process.platform !== "win32") process.kill(-shell.proc.pid, "SIGKILL");
    else shell.proc.kill();
  } catch {
    try {
      shell.proc.kill();
    } catch {}
  }
}

export function closeAllTerminalSessions(): void {
  for (const shell of shells.splice(0)) closeShell(shell);
  lastInteractiveShell = null;
}

function backendForPlatform(): Backend {
  if (process.platform === "win32") return "cmd";
  return Bun.which("script") ? "pty" : "pipe";
}

function spawnShellProcess(backend: Backend, workdir: string, env: Record<string, string>): any {
  if (backend === "pty") {
    const scriptPath = Bun.which("script") || "script";
    const args = process.platform === "darwin"
      ? [scriptPath, "-q", "/dev/null", "bash"]
      : [scriptPath, "-q", "-f", "-c", "bash", "/dev/null"];
    return Bun.spawn(args, {
      cwd: workdir,
      env: { ...env, TERM: env.TERM || "xterm-256color", GIT_PAGER: env.GIT_PAGER || "cat", PAGER: env.PAGER || "cat" },
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  }
  if (backend === "pipe") {
    const shellCommand = Bun.which("bash")
      ? "exec bash --noprofile --norc 2>&1"
      : "exec sh 2>&1";
    return Bun.spawn(["sh", "-c", shellCommand], {
      cwd: workdir,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  }
  return Bun.spawn(["cmd.exe", "/Q"], {
    cwd: workdir,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function initializeShell(shell: TerminalShell): Promise<void> {
  const ready = `__FREEHAND_READY_${randomUUID().replaceAll("-", "")}__`;
  const waitFor = (condition: () => boolean): Promise<boolean> => waitForCondition(condition, 8000);
  let ok = false;
  if (shell.backend === "cmd") {
    writeInput(shell, `echo ${ready}\n`);
    ok = await waitFor(() => {
      try {
        return fs.existsSync(shell.logPath) && fs.readFileSync(shell.logPath, "utf8").includes(ready);
      } catch {
        return false;
      }
    });
  } else {
    const setup = `stty -echo 2>/dev/null; bind 'set enable-bracketed-paste off' 2>/dev/null; export PS1='' PS2=''; set +H 2>/dev/null; exec 3>>${shellQuote(shell.statusPath)} 4>>${shellQuote(shell.cwdPath)}; __fh_seq=0; export PROMPT_COMMAND='__ec=$?; __fh_seq=$((__fh_seq+1)); printf "__FREEHAND_AUTO_%s_%s__\\n" "$__fh_seq" "$__ec" >&3; printf "__FREEHAND_CWD_%s__\\n" "$PWD" >&4'`;
    if (shell.backend === "pty") {
      // The readiness marker is a separate second command. Waiting for the
      // prompt-hook sequence twice guarantees the hook is installed before a
      // user command can start, so initialization cannot be mistaken for that
      // command's completion.
      writeInput(shell, `${setup}\n`);
      const hooked = await waitFor(() => latestStatusSeq(shell) >= 1);
      if (hooked) writeInput(shell, `printf '${ready}\\n' >&3\n`);
      ok = hooked && await waitFor(() => latestStatusSeq(shell) >= 2 && readStatus(shell).includes(ready));
    } else {
      writeInput(shell, `${setup}; printf '${ready}\\n' >&3\n`);
      ok = await waitFor(() => readStatus(shell).includes(ready));
    }
  }
  if (!ok) {
    closeShell(shell);
    throw new Error("persistent terminal did not become ready");
  }
  shell.ready = true;
}

function allocateShell(): TerminalShell | null {
  for (const shell of shells) {
    if (!shell.dead && shell.ready && !shell.busy) {
      shell.busy = true;
      return shell;
    }
  }
  const maxSessions = Math.max(1, Number(runtime.cfg.terminal_max_sessions || 4));
  if (shells.filter((shell) => !shell.dead).length >= maxSessions) return null;

  shellCounter += 1;
  const id = shellCounter;
  const stamp = `${Date.now()}_${id}`;
  const workdir = path.resolve(String(runtime.cfg.workdir || "."));
  fs.mkdirSync(workdir, { recursive: true });
  fs.mkdirSync(terminalDir, { recursive: true });
  const backend = backendForPlatform();
  const logPath = path.join(terminalDir, `shell_${stamp}.log`);
  const statusPath = path.join(terminalDir, `shell_${stamp}.status`);
  const cwdPath = path.join(terminalDir, `shell_${stamp}.cwd`);
  fs.writeFileSync(logPath, "");
  fs.writeFileSync(statusPath, "");
  fs.writeFileSync(cwdPath, "");
  const env = filteredEnvironment(runtime.cfg.shell_environment_policy);
  const proc = spawnShellProcess(backend, workdir, env);
  const shell: TerminalShell = {
    id,
    backend,
    proc,
    stdin: proc.stdin,
    logPath,
    statusPath,
    cwdPath,
    bytes: 0,
    outputTruncated: false,
    busy: true,
    dead: false,
    ready: false,
    active: null,
    lastCompleted: null,
    createdAt: Date.now(),
  };
  shells.push(shell);
  void readStreamToLog(shell, proc.stdout);
  void readStreamToLog(shell, proc.stderr);
  proc.exited.then(() => {
    shell.dead = true;
    shell.busy = false;
  }).catch(() => {
    shell.dead = true;
    shell.busy = false;
  });
  return shell;
}

async function acquireShell(): Promise<TerminalShell> {
  while (true) {
    const shell = allocateShell();
    if (shell) {
      if (!shell.ready) {
        await initializeShell(shell);
        for (let i = 0; i < 30; i += 1) {
          const diskSize = fs.existsSync(shell.logPath) ? fs.statSync(shell.logPath).size : 0;
          if (shell.bytes >= diskSize && diskSize > 0) break;
          await sleepSeconds(0.05);
        }
        await sleepSeconds(0.1);
      }
      return shell;
    }
    await sleepSeconds(0.05);
  }
}

function markerInput(command: string, active: ActiveCommand, shell: TerminalShell): string {
  if (shell.backend === "pty") return `${command}\n`;
  if (shell.backend === "cmd") {
    return `${command}\necho __FREEHAND_DONE_${active.id}_%ERRORLEVEL%__ >> "${shell.statusPath}"\n`;
  }
  return `${command}\n__freehand_ec=$?\nprintf '__FREEHAND_DONE_${active.id}_%s__\\n' "$__freehand_ec" >&3\nprintf '__FREEHAND_CWD_%s__\\n' "$PWD" >&4\n`;
}

function checkActive(shell: TerminalShell): void {
  const active = shell.active;
  if (!active) return;
  const status = completionStatus(shell, active);
  if (status !== null) {
    shell.lastCompleted = { active, status, completedAt: Date.now() };
    shell.active = null;
    shell.busy = false;
    return;
  }
  if (processExited(shell)) {
    shell.active = null;
    shell.busy = false;
    shell.dead = true;
  }
}

function mostRecentActiveShell(): TerminalShell | null {
  for (const shell of shells) checkActive(shell);
  if (lastInteractiveShell && !lastInteractiveShell.dead && lastInteractiveShell.active) return lastInteractiveShell;
  const active = shells
    .filter((shell) => !shell.dead && shell.active)
    .sort((a, b) => (b.active?.startedAt || 0) - (a.active?.startedAt || 0));
  return active[0] || null;
}

function mostRecentCompletedShell(): TerminalShell | null {
  for (const shell of shells) checkActive(shell);
  const completed = shells
    .filter((shell) => !shell.dead && shell.lastCompleted)
    .sort((a, b) => (b.lastCompleted?.completedAt || 0) - (a.lastCompleted?.completedAt || 0));
  return completed[0] || null;
}

async function settleOutput(shell: TerminalShell): Promise<void> {
  const before = shell.bytes;
  await sleepSeconds(0.05);
  if (shell.bytes !== before) await sleepSeconds(0.05);
}

function renderTerminalControlText(text: string): string {
  const lines = [""];
  let column = 0;
  const put = (char: string): void => {
    let line = lines[lines.length - 1];
    if (column < line.length) {
      line = `${line.slice(0, column)}${char}${line.slice(column + 1)}`;
    } else {
      line = `${line}${" ".repeat(column - line.length)}${char}`;
    }
    lines[lines.length - 1] = line;
    column += 1;
  };
  for (const char of text) {
    if (char === "\n") {
      lines.push("");
      column = 0;
    } else if (char === "\r") {
      column = 0;
    } else if (char === "\b") {
      column = Math.max(0, column - 1);
    } else {
      const code = char.codePointAt(0) || 0;
      if (char === "\t" || (code >= 32 && !(code >= 127 && code <= 159))) put(char);
    }
  }
  return lines.join("\n");
}

function normalizeTerminalText(text: string): string {
  const withoutAnsi = text
    .replace(/\x1b\][^\x07]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\([0-9A-Za-z]/g, "")
    .replace(/\x1b[@-Z\\-_]/g, "");
  return renderTerminalControlText(withoutAnsi);
}

async function snapshotResult(
  shell: TerminalShell,
  active: ActiveCommand,
  outputPath: string,
  suffix: string,
  exitCode: number,
  timedOut: boolean,
  isError = false,
): Promise<ToolExecutionResult> {
  await settleOutput(shell);
  const endOffset = shell.bytes;
  await copyRange(shell.logPath, active.lastReportedOffset, endOffset, outputPath);
  active.lastReportedOffset = endOffset;
  const raw = normalizeTerminalText(readOutputFile(outputPath).toString("utf8"));
  const shown = truncateMiddle(raw, Number(runtime.cfg.tool_output_max_chars || 40000), outputPath).replace(/\n+$/, "");
  const text = `${shown ? `${shown}\n` : ""}${suffix}`;
  return {
    text,
    isError,
    observation: {
      kind: "TerminalObservation",
      command: active.command,
      content: [{ type: "text", text: shown }],
      exit_code: exitCode,
      timeout: timedOut,
      is_error: isError,
      full_output_path: outputPath,
      metadata: {
        exit_code: exitCode,
        working_dir: latestCwd(shell) || path.resolve(String(runtime.cfg.workdir || ".")),
        suffix,
        terminal_shell: shell.id,
        backend: shell.backend,
      },
    },
  };
}

function timeoutSuffix(timeout: number): string {
  return `\n[The command timed out after ${timeout} seconds. You may wait longer by sending an empty command '', send input with is_input=true, send keys such as C-c, or use reset=true to discard the terminal state. The process was not killed by this timeout.]`;
}

function noChangeSuffix(seconds: number): string {
  return `\n[The command produced no new output for ${seconds} seconds. It may still be running. Poll with an empty command '', interact using is_input=true, or send C-c to interrupt it.]`;
}

function specialBytes(command: string): string | null {
  const key = command.trim().toUpperCase();
  return SPECIAL_KEYS[key] || ctrlKey(key);
}

function normalizeTerminalArgs(args: JsonObject): JsonObject {
  const copy = { ...args };
  if (copy.timeout === undefined && copy.timeout_s !== undefined) copy.timeout = copy.timeout_s;
  return copy;
}

export async function runTerminalTool(rawArgs: JsonObject, outputPath: string): Promise<ToolExecutionResult> {
  const args = normalizeTerminalArgs(rawArgs);
  if (typeof args.command !== "string") {
    return { text: "[error] terminal command must be a string", isError: true };
  }
  const command = args.command;
  const isInput = args.is_input === true;
  const hardTimeout = args.timeout === undefined || args.timeout === null ? null : Number(args.timeout);
  if (hardTimeout !== null && (!Number.isFinite(hardTimeout) || hardTimeout < 0 || hardTimeout > 86400)) {
    return { text: "[error] timeout must be a number in the range 0-86400", isError: true };
  }

  if (args.reset === true) {
    closeAllTerminalSessions();
    if (!command) {
      return { text: "[terminal reset; all persistent shell sessions were discarded]", observation: { kind: "TerminalObservation", command, exit_code: null, reset: true } };
    }
  }

  let shell: TerminalShell;
  let active: ActiveCommand;
  if (isInput || command === "") {
    const existing = mostRecentActiveShell();
    if (!existing || !existing.active) {
      const completedShell = isInput ? mostRecentCompletedShell() : null;
      if (completedShell?.lastCompleted) {
        const completed = completedShell.lastCompleted;
        return snapshotResult(
          completedShell,
          completed.active,
          outputPath,
          `\n[The command completed with exit code ${completed.status}.]`,
          completed.status,
          false,
        );
      }
      const message = isInput
        ? "No previous running command to interact with."
        : "No previous running command to retrieve logs from.";
      return { text: `[error] ${message}`, isError: true };
    }
    shell = existing;
    active = existing.active;
    if (isInput) {
      const keyBytes = specialBytes(command);
      try {
        if (keyBytes !== null && (shell.backend === "pty" || shell.backend === "cmd")) {
          writeInput(shell, keyBytes);
        } else if (keyBytes === "\x03" && shell.backend === "pipe") {
          try {
            process.kill(-shell.proc.pid, "SIGINT");
          } catch {
            writeInput(shell, keyBytes);
          }
        } else {
          writeInput(shell, command.endsWith("\n") || keyBytes !== null ? command : `${command}\n`);
        }
      } catch (error) {
        return { text: `[error] could not write terminal input: ${String(error)}`, isError: true };
      }
    }
  } else {
    shell = await acquireShell();
    active = {
      id: randomUUID().replaceAll("-", ""),
      command,
      startOffset: shell.bytes,
      lastReportedOffset: shell.bytes,
      startSeq: latestStatusSeq(shell),
      startedAt: Date.now(),
    };
    shell.active = active;
    shell.busy = true;
    lastInteractiveShell = shell;
    try {
      writeInput(shell, markerInput(command, active, shell));
    } catch (error) {
      shell.active = null;
      shell.busy = false;
      return { text: `[error] could not write terminal command: ${String(error)}`, isError: true };
    }
  }

  const noChangeSeconds = Math.max(1, Number(runtime.cfg.terminal_no_change_timeout_s || 30));
  const started = Date.now();
  let lastBytes = shell.bytes;
  let lastChange = Date.now();
  let outcome: "completed" | "hard_timeout" | "no_change_timeout" | "dead" = "completed";
  while (true) {
    checkActive(shell);
    if (!shell.active) {
      outcome = shell.dead && completionStatus(shell, active) === null ? "dead" : "completed";
      break;
    }
    if (shell.bytes !== lastBytes) {
      lastBytes = shell.bytes;
      lastChange = Date.now();
    }
    if (hardTimeout !== null && (Date.now() - started) / 1000 >= hardTimeout) {
      outcome = "hard_timeout";
      break;
    }
    if (hardTimeout === null && (Date.now() - lastChange) / 1000 >= noChangeSeconds) {
      outcome = "no_change_timeout";
      break;
    }
    await sleepSeconds(0.04);
  }

  const status = completionStatus(shell, active);
  if (outcome === "completed" && status !== null) {
    return snapshotResult(
      shell,
      active,
      outputPath,
      `\n[The command completed with exit code ${status}.]`,
      status,
      false,
    );
  }
  if (outcome === "dead") {
    return snapshotResult(
      shell,
      active,
      outputPath,
      "\n[The terminal process exited or stopped responding while this command was running, so its result is unknown. A new terminal session will be created automatically for the next command; state from the old session is gone.]",
      -1,
      false,
      true,
    );
  }
  const seconds = outcome === "hard_timeout" ? Number(hardTimeout) : noChangeSeconds;
  return snapshotResult(
    shell,
    active,
    outputPath,
    outcome === "hard_timeout" ? timeoutSuffix(seconds) : noChangeSuffix(seconds),
    -1,
    outcome === "hard_timeout",
  );
}
