import { benchmarkDb, defaultDatabase } from "../db/store";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import type { Attempt, Mode, Rate, RequestObservation, Settings, Target, Task, Usage } from "./contracts";
import { baseUrl, bounds, matchingRate, readRates, readTargets } from "./config";
import { proxyFixture } from "./fixture";
import { kiloCatalog, kiloFreeBase, kiloFreeRates, kiloTargets } from "./kilo";
import { startGateway } from "./gateway";
import { mockTargets, startMock } from "./mock";
import { agentEntry, jailBun, prepareWorkspace, runChild, sandbox, workspaceCli } from "./sandbox";
import { scoreAttempt } from "./verdict";
import { estimateCost, leaderboard } from "./summary";
import { moduleSource, suiteId, suiteVersion, tasks } from "./suite";

const root = resolve(import.meta.dir, "../..");
const driver = resolve(import.meta.dir, "verify.mjs");
const help = [
  "bun run bench -- --mode mock|proxy-mock|live [options]",
  "  --db PATH          SQLite database (default: bench/results/benchmark.sqlite)",
  "  --out DIR           New directory for leaderboard.json and attempts.jsonl",
  "  --tasks IDS         Optional comma-separated subset (default: all 12)",
  "  --repeats N         Attempts per task × model (default: 3)",
  "  --timeout-ms N      Agent deadline (default: 90000)",
  "  --profile standard|bash-only  Model-facing tool profile (default: standard)",
  "  --max-turns N       Harness turn cap (default: 12)",
  "  --max-requests N    Network calls per attempt (default: 16)",
  "  --max-output-tokens N  Per-call output cap (default: 2048)",
  "Live only: --allow-live --base-url URL --models FILE [--rates FILE]",
  "  or: --mode live --allow-live --kilo-free [--models FILE]",
  "Credentials (proxy only): FREELLMAPI_API_KEY (used by the host gateway, not by the agent).",
].join("\n");

const { values } = parseArgs({ args: process.argv.slice(2).filter((x,i) => !(i===0 && x==="--")), options: {
  mode:{type:"string"}, out:{type:"string"}, db:{type:"string"}, tasks:{type:"string"}, repeats:{type:"string"}, profile:{type:"string"},
  "timeout-ms":{type:"string"}, "max-turns":{type:"string"}, "max-requests":{type:"string"},
  "max-output-tokens":{type:"string"}, "allow-live":{type:"boolean"}, "base-url":{type:"string"},
  "kilo-free":{type:"boolean"}, models:{type:"string"}, rates:{type:"string"}, help:{type:"boolean"},
} });

function harnessRevision() {
  const git = (args: string[]) => Bun.spawnSync(["git", "-C", root, ...args], { stderr:"ignore" }).stdout.toString().trim();
  const commit = git(["rev-parse", "HEAD"]) || "unversioned";
  const changed = git(["status", "--porcelain", "--", "src", "bench/runner"]);
  return changed ? commit + "+dirty" : commit;
}

export function order(targets: Target[], selected: Task[], repeats: number) {
  // All models see each task near the same time; rotate the first model.
  return Array.from({length:repeats}, (_,r) => selected.flatMap((task,j) =>
    targets.map((_,i) => ({target:targets[(i+j+r)%targets.length],task,repeat:r+1})))).flat();
}

export async function verify(task: Task, workspace: string, bun: string) {
  let checksPassed = 0;
  const start = performance.now();
  try {
    const file = lstatSync(workspace + "/task.mjs");
    if (!file.isFile() || file.size > 1_000_000) return { checksPassed, ms:0 };
    if (task.category === "CLI") {
      const cli = workspace + "/cli.mjs";
      const entry = lstatSync(cli);
      if (!entry.isFile() || entry.size !== Buffer.byteLength(workspaceCli) || readFileSync(cli,"utf8") !== workspaceCli) {
        return { checksPassed, ms:0 };
      }
    }
  } catch { return { checksPassed, ms:0 }; }
  for (const c of task.checks) {
    const p = await runChild(sandbox([jailBun,"/runtime/verify.mjs",task.category === "CLI" ? "cli" : "module"],
      { bun, workspace, driver }), 2_500, JSON.stringify(c.input), undefined, true);
    const marker = "FREEHAND_VERIFIER_READY\n";
    if (!p.stdout.startsWith(marker)) return { checksPassed:null, ms:Math.round(performance.now()-start) };
    if (p.code !== 0 || p.timedOut) continue;
    try {
      if (isDeepStrictEqual(JSON.parse(p.stdout.slice(marker.length)), c.output)) checksPassed++;
    } catch {}
  }
  return { checksPassed, ms:Math.round(performance.now()-start) };
}

function totals(requests: RequestObservation[]): Usage | null {
  const valid = requests.filter(x => x.verified && !x.streamError && x.usageSource === "provider" && x.usage);
  if (valid.length !== requests.length || valid.length === 0) return null;
  return valid.reduce<Usage>((a, b) => ({
    input:a.input+b.usage!.input, cachedInput:a.cachedInput === null || b.usage!.cachedInput === null ? null : a.cachedInput + b.usage!.cachedInput,
    cacheWrite:a.cacheWrite === null || b.usage!.cacheWrite === null ? null : a.cacheWrite + b.usage!.cacheWrite, output:a.output+b.usage!.output,
  }), {input:0,cachedInput:0,cacheWrite:0,output:0});
}

async function attempt(opts: {
  rootTmp: string; runtime: string; bun: string; target: Target; task: Task; repeat: number;
  mode: Mode; origin: "proxy" | "kilo"; pinProvider: boolean; url: string; key?: string; settings: Settings; rates: Rate[]; revision: string;
}): Promise<Attempt> {
  const d = mkdtempSync(opts.rootTmp + "/a-");
  const workspace = d + "/w", session = d + "/s", socketDir = d + "/ipc";
  mkdirSync(socketDir);
  mkdirSync(session);
  const { task, settings, target, mode } = opts;
  const startedAt = new Date().toISOString();
  const observations: RequestObservation[] = [];
  let stoppedRequests: RequestObservation[] | undefined;
  const controller = new AbortController();
  const gateway = startGateway({ socket: socketDir+"/api.sock", baseUrl:opts.url, key:opts.key,
    target, mode, origin:opts.origin, pinProvider:opts.pinProvider, maxRequests:settings.maxRequests, maxOutputTokens:settings.maxOutputTokens,
    observations, signal:controller.signal });
  try {
    prepareWorkspace(workspace, moduleSource(task.starter));
    writeFileSync(session + "/task.md", [
      "Task id: "+task.id, task.prompt, "",
      "Work in /workspace. Edit task.mjs; preserve its exported run function and use only built-in JavaScript.",
      "cli.mjs reads one JSON argument from stdin and prints the result. Do not change the CLI or hardcode examples.",
    ].join("\n"));
    if (settings.profile === "bash-only") {
      writeFileSync(session + "/prompt.md", [
        "You are a coding agent. Work in /workspace using bash to complete the task.",
        "Use the shell to inspect, edit and test files. Set a command timeout when needed.",
        "Your editable conversation is at {transcript_path}; keep only relevant history.",
        "Return a final reply without a tool call when your changes are ready.",
      ].join("\n"));
    }
    writeFileSync(session + "/config.json", JSON.stringify({
      model:target.model, provider:"openai-chat", api_base:"http://benchmark.local/v1", api_key_env:"",
      tool_profile:settings.profile, stream:true, prompt_cache_key:false, parallel_tool_calls:false, keep_reasoning_items:false,
      workdir:"/workspace", shell_environment_policy:{inherit:"core"}, terminal_max_sessions:1,
      bash_timeout_s:10, terminal_no_change_timeout_s:10, terminal_max_output_bytes:250_000,
      max_turns:settings.maxTurns, max_output_tokens:settings.maxOutputTokens,
      request_max_retries:0, stream_max_retries:0, stream_idle_timeout_ms:Math.min(settings.timeoutMs,opts.origin === "kilo" ? 90_000 : 30_000),
      condenser_enabled:false,
    }));
    const result = await runChild(sandbox([jailBun,agentEntry,"--jsonl","--no-context"], {
      bun:opts.bun, runtime:opts.runtime, workspace, session, socketDir,
    }), settings.timeoutMs, undefined, () => {
      // Capture the in-flight phase before cancellation mutates transport state.
      stoppedRequests = gateway.snapshot();
      controller.abort();
    });
    const requests = stoppedRequests ?? gateway.snapshot();
    controller.abort();
    await gateway.server.stop(true);
    const verifier = await verify(task, workspace, opts.bun);
    const checksPassed = verifier.checksPassed;
    let agentStatus: string | null = null;
    const states = ["running","done","finished","error","context_full","stopped_refusal","stopped_max_turns",
      "stopped_max_cost","stopped_usage_limit","stopped_cancelled"];
    try {
      const meta = session + "/.state/meta.json";
      const stat = lstatSync(meta);
      if (stat.isFile() && stat.size <= 16_384 && realpathSync(meta) === meta) {
        const status = JSON.parse(readFileSync(meta,"utf8")).status;
        if (states.includes(status)) agentStatus = status;
      }
    } catch {}
    const evaluation = scoreAttempt({
      requests,timedOut:result.timedOut,budgetExceeded:gateway.budgetExceeded(),exitCode:result.code,
      checksPassed,checksTotal:task.checks.length,agentStatus,
    });
    const usage = totals(requests);
    const rate = matchingRate(opts.rates,target,startedAt);
    return {
      schemaVersion:1, mode, suiteVersion, harnessRevision:opts.revision, transport:opts.origin === "kilo" ? "kilo-free" : mode === "mock" ? "local-mock" : "freellmapi", target, taskId:task.id,
      repeat:opts.repeat, startedAt, durationMs:result.durationMs, verifierMs:verifier?.ms ?? null,
      ...evaluation, evaluationVersion:2, agentStatus, upstreamElapsedMs:requests.reduce((n,q)=>n+q.elapsedMs,0), checksPassed:checksPassed ?? 0, checksTotal:task.checks.length, exitCode:result.code, requests,
      usage, estimatedCostUsd: usage && rate ? estimateCost(usage,rate) : null,
      pricing: rate ? {source:rate.source,effectiveAt:rate.effectiveAt,basis:rate.cachePolicy ?? "reported"} : null,
    };
  } finally {
    controller.abort();
    await gateway.server.stop(true);
    rmSync(d, {recursive:true,force:true});
  }
}

async function main() {
  if (values.help) { console.log(help); return; }
  const mode = values.mode ?? "mock";
  if (mode !== "mock" && mode !== "proxy-mock" && mode !== "live") throw new Error("Invalid --mode");
  const settings = bounds(values);
  const ids = values.tasks?.split(",");
  if (ids && (new Set(ids).size !== ids.length || ids.some(id => !tasks.some(t => t.id === id)))) throw new Error("Unknown or duplicate --tasks");
  const selected = ids ? ids.map(id => tasks.find(x => x.id === id)!) : tasks;
  const out = resolve(values.out ?? root + "/bench/results/" + mode + "-" + new Date().toISOString().replace(/[:.]/g,"-"));
  if (existsSync(out)) throw new Error("Output directory exists; choose a fresh --out");
  const revision = harnessRevision();
  const digest = createHash("sha256").update(JSON.stringify(selected)).digest("hex");
  const work = mkdtempSync(tmpdir() + "/fhb-");
  const runtime = work + "/runtime";
  const bun = realpathSync(process.execPath);
  let key: string | undefined;
  let pinProvider = false;
  let targets = mockTargets;
  let url = "";
  let mock: ReturnType<typeof startMock> | undefined;
  let db: ReturnType<typeof benchmarkDb> | undefined;
  let runId: string | undefined;
  let completed = false;
  let stopFixture: (() => Promise<void>) | undefined;
  try {
    if (process.platform !== "linux" || !Bun.which("bwrap") || !Bun.which("prlimit")) {
      throw new Error("This runner requires Linux with bubblewrap and prlimit; dashboard imports work on any OS.");
    }
    const probe = await runChild(sandbox([jailBun,"-e","console.log('isolated')"], { bun, workspace:work }), 3_000,undefined,undefined,true);
    if (probe.code !== 0 || probe.stdout.trim() !== "isolated") throw new Error("Bubblewrap isolation is unavailable; no unsandboxed fallback.");
    const origin = values["kilo-free"] ? "kilo" : "proxy";
    if (origin === "kilo" && (mode !== "live" || !values["allow-live"] || values["base-url"] || values.rates)) {
      throw new Error("--kilo-free requires --mode live --allow-live and does not accept --base-url or --rates");
    }
    if (origin === "kilo") {
      if (!Bun.which("curl")) throw new Error("Anonymous Kilo transport requires curl");
      url = kiloFreeBase;
      targets = values.models ? readTargets(resolve(values.models)) : kiloTargets;
      await kiloCatalog(targets);
    } else if (mode === "live") {
      if (!values["allow-live"] || !values["base-url"] || !values.models || !process.env.FREELLMAPI_API_KEY) {
        throw new Error("Live mode requires --allow-live, --base-url, --models and FREELLMAPI_API_KEY");
      }
      key = process.env.FREELLMAPI_API_KEY;
      url = baseUrl(values["base-url"]);
      targets = readTargets(resolve(values.models));
      const res = await fetch(url+"/models", { headers:{authorization:"Bearer "+key}, redirect:"error",signal:AbortSignal.timeout(5_000) });
      if (!res.ok) throw new Error("Could not authenticate against the proxy model list");
      const { data:listed, provider_selection } = await res.json() as {data?: {id:string;owned_by?:string}[];provider_selection?:boolean};
      if (!Array.isArray(listed)) throw new Error("Malformed /v1/models response");
      pinProvider = provider_selection === true;
      for (const target of targets) {
        const matches = listed.filter(x => x.id === target.model);
        if (pinProvider && matches.filter(x => x.owned_by === target.provider).length === 1) continue;
        if (!pinProvider && matches.length === 1 && matches[0].owned_by === target.provider) continue;
        throw new Error("No unique exact deployment for " + target.id + ". Check the selected provider/model or upgrade the proxy for duplicate IDs.");
      }
    } else {
      mock = startMock();
      url = mock.url.origin + "/v1";
      if (mode === "proxy-mock") {
        const fixture = await proxyFixture(url);
        url = fixture.baseUrl; key = fixture.key; targets = fixture.targets; stopFixture = fixture.stop;
      }
    }
    const rates = origin === "kilo" ? kiloFreeRates(targets) : values.rates ? readRates(resolve(values.rates)) : mode === "mock" ? mockTargets.map((t,i) => ({
      provider: t.provider, model:t.model, source:"Synthetic demo, not billed", effectiveAt:"2000-01-01",
      inputPerMTok:.9+i*1.5, cachedInputPerMTok:.15+i*.3, outputPerMTok:3+i*2.5,
    })) : [];
    mkdirSync(runtime);
    // The sandbox sees only Bun + the compiled harness, never the checkout.
    await Bun.write(runtime + "/bun", Bun.file(bun));
    chmodSync(runtime + "/bun",0o755);
    const build = await Bun.build({ entrypoints:[root+"/src/agent.ts"], target:"bun", outdir:runtime });
    if (!build.success) throw new Error("Could not bundle the FreeHand harness");
    db = benchmarkDb(values.db === ":memory:" ? ":memory:" : resolve(values.db ?? defaultDatabase));
    runId = db.start(mode);
    mkdirSync(out, {recursive:true,mode:0o700});
    const jsonl = out + "/attempts.jsonl";
    writeFileSync(jsonl,"",{mode:0o600});

    let interrupted = false;
    const markInterrupted = () => { interrupted = true; };
    process.on("SIGINT",markInterrupted); process.on("SIGTERM",markInterrupted);
    try {
      for (const job of order(targets,selected,settings.repeats)) {
        if (interrupted) throw new Error("Benchmark interrupted; completed attempts are still in attempts.jsonl");
        const row = await attempt({...job, mode, origin, pinProvider, url, key, settings, rates, revision, rootTmp:work, runtime, bun});
        db.record(runId,row);
        appendFileSync(jsonl,JSON.stringify(row)+"\n");
        console.log(targets.find(t=>t.id===row.target.id)?.label + " | " + row.taskId + " #" + row.repeat + " | " + row.verdict);
      }
    } finally { process.off("SIGINT",markInterrupted); process.off("SIGTERM",markInterrupted); }
    const summary = { ...leaderboard({ kind:mode, rows:db.readAttempts(runId), tasks:selected, targets, settings,
      revision, suiteId, suiteVersion, taskDigest:digest }), runId };
    db.end(runId,summary);
    completed = true;
    writeFileSync(out+"/leaderboard.tmp",JSON.stringify(summary,null,2)+"\n");
    renameSync(out+"/leaderboard.tmp",out+"/leaderboard.json");
    console.log("Wrote " + out + "/leaderboard.json and attempts.jsonl");
  } finally {
    if (db && runId && !completed) db.end(runId);
    db?.close();
    await stopFixture?.();
    await mock?.stop(true);
    rmSync(work,{recursive:true,force:true});
  }
}

if (import.meta.main) await main().catch(err => { console.error(err instanceof Error ? err.message : String(err)); process.exitCode=1; });
