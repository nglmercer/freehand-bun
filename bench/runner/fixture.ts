import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { mockTargets } from "./mock";
import type { Target } from "./contracts";

export async function proxyFixture(mockBaseUrl: string) {
  const exe = process.env.FREEHAND_PROXY_FIXTURE;
  if (!exe) throw new Error("Set FREEHAND_PROXY_FIXTURE to the compiled bench-proxy-fixture executable (see bench/README.md).");
  const home = mkdtempSync(tmpdir() + "/fh-proxy-home-");
  const child = Bun.spawn([resolve(exe), mockBaseUrl, ...mockTargets.map(x => x.model)], {
    stdin: "pipe", stdout: "pipe", stderr: "ignore", cwd: home,
    env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: home, LANG: "C.UTF-8" },
  });
  const stop = async () => {
    try { child.stdin.end(); } catch {}
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 5_000);
    try { await child.exited; } finally { clearTimeout(timer); rmSync(home, { recursive:true, force:true }); }
  };
  try {
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 20_000);
    try {
      while (!buf.includes("\n")) {
        const item = await reader.read();
        if (item.done || buf.length > 16_384) throw new Error("Proxy fixture exited without a ready line");
        buf += decoder.decode(item.value, { stream: true });
      }
    } finally { clearTimeout(timer); reader.releaseLock(); }
    const info = JSON.parse(buf.split("\n")[0]);
    const url = new URL(info.baseUrl);
    if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.pathname !== "/v1"
      || !url.port || url.username || url.password || url.search || url.hash
      || typeof info.provider !== "string" || typeof info.apiKey !== "string" || !info.apiKey) {
      throw new Error("Invalid proxy fixture metadata");
    }
    const targets: Target[] = mockTargets.map(x => {
      if (info.routes?.[x.model] !== info.provider + "/" + x.model) throw new Error("Proxy fixture route mismatch");
      return { ...x, provider: info.provider };
    });
    const unauthorized = await fetch(url.href + "/models", { signal: AbortSignal.timeout(3_000) });
    if (![401, 403].includes(unauthorized.status)) throw new Error("Proxy fixture unexpectedly allows anonymous inference");
    const models = await fetch(url.href + "/models", {
      headers: { authorization: "Bearer " + info.apiKey }, signal: AbortSignal.timeout(3_000),
    });
    if (!models.ok) throw new Error("Proxy fixture rejected its test key");
    return { baseUrl: url.href, key: info.apiKey as string, targets, stop };
  } catch (err) { await stop(); throw err; }
}
