import fs from "node:fs";
import path from "node:path";
import { filteredEnvironment } from "./env";
import { runtime } from "./state";
import type { JsonObject } from "./types";

export const OUTPUT_FILE_LIMIT = 4 * 1024 * 1024;
export const OUTPUT_HALF_LIMIT = 2 * 1024 * 1024;

export class CappedOutput {
  private allParts: Buffer[] = [];
  private firstParts: Buffer[] = [];
  private tailParts: Buffer[] = [];
  private allBytes = 0;
  private firstBytes = 0;
  private tailBytes = 0;
  private overflow = false;
  totalBytes = 0;

  add(chunk: Buffer): void {
    if (chunk.length === 0) return;
    this.totalBytes += chunk.length;

    if (this.firstBytes < OUTPUT_HALF_LIMIT) {
      const wanted = OUTPUT_HALF_LIMIT - this.firstBytes;
      const part = Buffer.from(chunk.subarray(0, wanted));
      this.firstParts.push(part);
      this.firstBytes += part.length;
    }

    this.tailParts.push(Buffer.from(chunk));
    this.tailBytes += chunk.length;
    while (this.tailBytes > OUTPUT_HALF_LIMIT && this.tailParts.length > 0) {
      const excess = this.tailBytes - OUTPUT_HALF_LIMIT;
      const first = this.tailParts[0];
      if (first.length <= excess) {
        this.tailParts.shift();
        this.tailBytes -= first.length;
      } else {
        this.tailParts[0] = first.subarray(excess);
        this.tailBytes -= excess;
      }
    }

    if (!this.overflow) {
      const remaining = OUTPUT_FILE_LIMIT - this.allBytes;
      if (chunk.length <= remaining) {
        this.allParts.push(Buffer.from(chunk));
        this.allBytes += chunk.length;
      } else {
        if (remaining > 0) this.allParts.push(Buffer.from(chunk.subarray(0, remaining)));
        this.overflow = true;
      }
    }
  }

  finish(): Buffer {
    if (!this.overflow) return Buffer.concat(this.allParts);
    const first = Buffer.concat(this.firstParts).subarray(0, OUTPUT_HALF_LIMIT);
    const tail = Buffer.concat(this.tailParts).subarray(0, OUTPUT_HALF_LIMIT);
    const marker = Buffer.from(
      `\n…[output truncated: ${this.totalBytes} bytes total; first and last 2MB kept]…\n`,
    );
    return Buffer.concat([first, marker, tail]);
  }
}

export async function collectStream(stream: ReadableStream<Uint8Array> | null, output: CappedOutput): Promise<void> {
  if (!stream) return;
  const reader = stream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    output.add(Buffer.from(value));
  }
}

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
  if (text.length <= maxChars) return text;
  const available = Math.max(0, maxChars - 120);
  const head = Math.ceil(available / 2);
  const tail = Math.floor(available / 2);
  const omitted = text.length - head - tail;
  const marker = `\n…[${omitted} chars truncated; full output: ${outputPath}]…\n`;
  return `${text.slice(0, head)}${marker}${text.slice(text.length - tail)}`;
}

export async function runBashTool(args: JsonObject, outputPath: string): Promise<string> {
  if (typeof args.command !== "string" || args.command.length === 0) {
    return "[error] bash command must be a non-empty string";
  }
  let timeoutS = args.timeout_s === undefined ? Number(runtime.cfg.bash_timeout_s || 120) : Number(args.timeout_s);
  if (!Number.isFinite(timeoutS) || timeoutS < 1 || timeoutS > 86400) {
    return "[error] timeout_s must be a number in the range 1-86400";
  }
  timeoutS = Math.floor(timeoutS);

  fs.writeFileSync(outputPath, `$ ${args.command}\n`);
  const workdir = path.resolve(String(runtime.cfg.workdir || "."));
  const env = filteredEnvironment(runtime.cfg.shell_environment_policy);
  const isWindows = process.platform === "win32";
  // Windows has no guaranteed bash or POSIX process groups; v1 uses cmd /c there and kills only the direct child.
  const spawnArgs = isWindows
    ? ["cmd", "/c", args.command]
    : ["sh", "-c", 'exec bash -lc "$1" 2>&1', "freehand-bash", args.command];

  const started = performance.now();
  const output = new CappedOutput();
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
    return `[error] failed to spawn command: ${String(error)}`;
  }

  const collectors = [
    collectStream(proc.stdout as ReadableStream<Uint8Array> | null, output),
    collectStream(proc.stderr as ReadableStream<Uint8Array> | null, output),
  ];
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTree(proc);
  }, timeoutS * 1000);

  let exitCode: number;
  try {
    exitCode = await proc.exited;
  } finally {
    clearTimeout(timer);
  }
  await Promise.race([
    Promise.allSettled(collectors),
    new Promise((resolve) => setTimeout(resolve, 1000)),
  ]);

  const body = output.finish();
  fs.writeFileSync(outputPath, Buffer.concat([Buffer.from(`$ ${args.command}\n`), body]));
  const elapsed = (performance.now() - started) / 1000;
  let text = body.toString("utf8");
  text = truncateMiddle(text, Number(runtime.cfg.tool_output_max_chars || 40000), outputPath);
  if (timedOut) {
    return `${text}\n[killed after ${timeoutS}s timeout]`;
  }
  return `${text}\n[exit ${exitCode}, ${elapsed.toFixed(1)}s]`;
}
