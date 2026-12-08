import fs from "node:fs";
import path from "node:path";
import { filteredEnvironment } from "./env";
import { runtime } from "./state";
import type { JsonObject } from "./types";

export const OUTPUT_FILE_LIMIT = 4_000_000;
export const OUTPUT_HALF_LIMIT = 2_000_000;

export function killProcessTree(proc: any): void {
  if (process.platform === "win32") {
    try {
      proc.kill();
    } catch {}
    return;
  }
  try {
    process.kill(-proc.pid, "SIGKILL");
  } catch {
    try {
      proc.kill();
    } catch {}
  }
}

export function truncateMiddle(text: string, maxChars: number, outputPath: string): string {
  if (maxChars <= 0 || text.length <= maxChars) return text;
  const head = Math.floor(maxChars / 2);
  const tail = maxChars - head;
  const removed = text.length - head - tail;
  return `${text.slice(0, head)}\n…[${removed} chars truncated; full output: ${outputPath}]…\n${text.slice(-tail)}`;
}

export function readOutputFile(outputPath: string): Buffer {
  const size = fs.statSync(outputPath).size;
  if (size <= OUTPUT_FILE_LIMIT) return fs.readFileSync(outputPath);

  const fd = fs.openSync(outputPath, "r");
  try {
    const first = Buffer.alloc(OUTPUT_HALF_LIMIT);
    const last = Buffer.alloc(OUTPUT_HALF_LIMIT);
    fs.readSync(fd, first, 0, OUTPUT_HALF_LIMIT, 0);
    fs.readSync(fd, last, 0, OUTPUT_HALF_LIMIT, size - OUTPUT_HALF_LIMIT);
    const marker = Buffer.from(
      `\n…[${size - OUTPUT_FILE_LIMIT} bytes omitted here; full output: ${outputPath}]…\n`,
    );
    return Buffer.concat([first, marker, last]);
  } finally {
    fs.closeSync(fd);
  }
}

export async function runBashTool(args: JsonObject, outputPath: string): Promise<string> {
  if (typeof args.command !== "string") {
    return "[error] bash command must be a string";
  }
  let timeoutS = args.timeout_s === undefined ? Number(runtime.cfg.bash_timeout_s || 120) : Number(args.timeout_s);
  if (!Number.isFinite(timeoutS) || timeoutS < 1 || timeoutS > 86400) {
    return "[error] timeout_s must be a number in the range 1-86400";
  }
  timeoutS = Math.floor(timeoutS);

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, `$ ${args.command}\n`);
  const workdir = path.resolve(String(runtime.cfg.workdir || "."));
  fs.mkdirSync(workdir, { recursive: true });
  const env = filteredEnvironment(runtime.cfg.shell_environment_policy);
  const isWindows = process.platform === "win32";
  // Windows has no guaranteed bash or POSIX process groups; v1 uses cmd /c there and kills only the direct child.
  const spawnArgs = isWindows
    ? ["cmd", "/c", args.command]
    : ["sh", "-c", 'exec bash -lc "$1"', "freehand-bash", args.command];

  const started = performance.now();
  const outputFd = fs.openSync(outputPath, "a");
  let proc: any;
  try {
    proc = Bun.spawn(spawnArgs, {
      cwd: workdir,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: !isWindows,
    });
  } catch (error) {
    fs.closeSync(outputFd);
    return `bash: the tool call failed (${String(error)})`;
  }

  const configuredMax = Number(runtime.cfg.terminal_max_output_bytes || 16_000_000);
  const maxBytes = Number.isFinite(configuredMax) ? Math.max(4096, configuredMax) : 16_000_000;
  const outputState = { bytes: 0, truncated: false };
  const writeOutput = (chunk: Uint8Array): void => {
    if (outputState.truncated) return;
    let buffer = Buffer.from(chunk);
    if (outputState.bytes + buffer.length > maxBytes) {
      buffer = buffer.subarray(0, Math.max(0, maxBytes - outputState.bytes));
    }
    if (buffer.length > 0) {
      fs.writeSync(outputFd, buffer);
      outputState.bytes += buffer.length;
    }
    if (outputState.bytes >= maxBytes) {
      const marker = Buffer.from(`\n…[output truncated at ${maxBytes} bytes; later output is not retained]…\n`);
      fs.writeSync(outputFd, marker);
      outputState.truncated = true;
    }
  };
  const pump = async (stream: any): Promise<void> => {
    if (!stream) return;
    try {
      for await (const chunk of stream) writeOutput(chunk);
    } catch {}
  };
  const stdoutPump = pump(proc.stdout);
  const stderrPump = pump(proc.stderr);

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(proc);
  }, timeoutS * 1000);

  let exitCode: number;
  try {
    exitCode = await proc.exited;
    await Promise.all([stdoutPump, stderrPump]);
  } finally {
    clearTimeout(timer);
    try {
      fs.closeSync(outputFd);
    } catch {}
  }

  const elapsed = (performance.now() - started) / 1000;
  let text = readOutputFile(outputPath).toString("utf8");
  const commandPrefix = `$ ${args.command}\n`;
  if (text.startsWith(commandPrefix)) text = text.slice(commandPrefix.length);
  const shown = truncateMiddle(text, Number(runtime.cfg.tool_output_max_chars || 40000), outputPath);
  const tail = timedOut ? `[killed after ${timeoutS}s timeout]` : `[exit ${exitCode}, ${elapsed.toFixed(1)}s]`;
  return `${shown.trim().length > 0 ? `${shown.replace(/\n+$/, "")}\n` : ""}${tail}`;
}
