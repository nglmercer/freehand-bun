import { mkdirSync, writeFileSync } from "node:fs";

const pathEnv = "/usr/bin:/bin";
export const jailBun = "/runtime/bun";
export const agentEntry = "/runtime/agent.js";

export function sandbox(args: string[], opts: {
  bun: string; workspace: string; runtime?: string; session?: string; socketDir?: string; driver?: string;
}) {
  return [
    "bwrap", "--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session", "--cap-drop", "ALL", "--clearenv",
    "--ro-bind", "/usr", "/usr", "--ro-bind-try", "/bin", "/bin",
    "--ro-bind-try", "/lib", "/lib", "--ro-bind-try", "/lib64", "/lib64",
    "--proc", "/proc", "--dev", "/dev", "--size", "16777216", "--tmpfs", "/tmp",
    "--dir", "/runtime",
    ...(opts.runtime ? ["--ro-bind", opts.runtime, "/runtime"] : ["--ro-bind", opts.bun, jailBun]),
    opts.driver ? "--ro-bind" : "--bind", opts.workspace, "/workspace",
    ...(opts.driver ? ["--ro-bind", opts.driver, "/runtime/verify.mjs"] : []),
    ...(opts.session ? ["--bind", opts.session, "/session", "--setenv", "FREEHAND_SESSION", "/session"] : []),
    ...(opts.socketDir ? ["--ro-bind", opts.socketDir, "/model", "--setenv", "FREEHAND_API_SOCKET", "/model/api.sock"] : []),
    "--setenv", "PATH", pathEnv, "--setenv", "HOME", "/tmp",
    "--setenv", "TERM", "dumb", "--setenv", "TZ", "UTC", "--setenv", "LANG", "C.UTF-8",
    "--chdir", "/workspace", "--", "prlimit", "--core=0", "--fsize=16777216", "--nofile=128", "--", ...args,
  ];
}

export async function runChild(args: string[], timeMs: number, input?: string, onTimeout?: () => void,
  capture = false) {
  const t0 = performance.now();
  const child = Bun.spawn(args, {
    env: { PATH: pathEnv, LANG: "C.UTF-8" },
    stdin: input === undefined ? "ignore" : new Blob([input]),
    stdout: capture ? "pipe" : "ignore", stderr: "ignore",
  });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    onTimeout?.();
    try { child.kill("SIGKILL"); } catch {}
  }, timeMs);
  const output = (async () => {
    if (!capture) return "";
    const reader = child.stdout!.getReader();
    const decoder = new TextDecoder();
    let bytes = 0;
    let out = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) return out + decoder.decode();
      bytes += chunk.value.byteLength;
      if (bytes > 65_536) {
        try { child.kill("SIGKILL"); } catch {}
        await reader.cancel();
        return out;
      }
      out += decoder.decode(chunk.value, { stream: true });
    }
  })();
  try {
    const [code, stdout] = await Promise.all([child.exited, output]);
    return { code, stdout, timedOut, durationMs: Math.round(performance.now() - t0) };
  } finally { clearTimeout(timer); }
}

export const workspaceCli = [
  'import {run} from "./task.mjs";',
  'const input = JSON.parse(await Bun.stdin.text());',
  'console.log(JSON.stringify(await run(input)));',
].join("\n") + "\n";

export function prepareWorkspace(dir: string, source: string) {
  mkdirSync(dir);
  writeFileSync(dir + "/task.mjs", source);
  writeFileSync(dir + "/cli.mjs",workspaceCli);
}
