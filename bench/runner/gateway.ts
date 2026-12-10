import { kiloPost } from "./kilo-http";
import type { Mode, RequestObservation, Target, Usage } from "./contracts";

const nonnegative = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) >= 0;
export function readUsage(value: any): Usage | null {
  if (!value || !nonnegative(value.prompt_tokens) || !nonnegative(value.completion_tokens)) return null;
  const cachedInput = value.prompt_tokens_details?.cached_tokens ?? value.prompt_cache_hit_tokens ?? null;
  const cacheWrite = value.prompt_tokens_details?.cache_write_tokens ?? value.cache_creation_input_tokens ?? null;
  if ((cachedInput !== null && !nonnegative(cachedInput)) || (cacheWrite !== null && !nonnegative(cacheWrite))
    || (cachedInput ?? 0) + (cacheWrite ?? 0) > value.prompt_tokens) return null;
  return { input: value.prompt_tokens, cachedInput, cacheWrite, output: value.completion_tokens };
}

export function inspectChunk(line: string, observation: RequestObservation, t0: number, mode: Mode, origin: "proxy" | "kilo" = "proxy") {
  if (!line.startsWith("data:")) return;
  let frame;
  try { frame = JSON.parse(line.slice(5).trim()); } catch { return; }
  if (!frame || typeof frame !== "object") return;
  if (frame.error) observation.streamError = true;
  if (observation.firstOutputMs === null && Array.isArray(frame.choices) && frame.choices.some((choice: any) => {
    const d = choice?.delta;
    return d && (d.content || d.tool_calls?.length || d.reasoning_content || d.reasoning || d.refusal);
  })) observation.firstOutputMs = Math.round(performance.now() - t0);
  const usage = readUsage(frame.usage);
  if (!usage) return;
  // FreeLLMAPI currently emits a trailing stop frame with estimated counters.
  // Keep an upstream usage-only frame if present; don't price proxy estimates.
  const estimate = origin === "proxy" && mode !== "mock" && !(
    (Array.isArray(frame.choices) && frame.choices.length === 0) || frame.usage.source === "provider"
  );
  if (!estimate || observation.usageSource !== "provider") {
    observation.usage = usage;
    observation.usageSource = estimate ? "proxy-estimate" : "provider";
  }
}

function error(status: number, message: string) {
  return Response.json({ error: { message, type: "benchmark_error" } }, { status });
}

export function startGateway(opts: {
  socket: string; baseUrl: string; key?: string; target: Target; mode: Mode; maxRequests: number;
  maxOutputTokens: number; origin?: "proxy" | "kilo"; pinProvider?: boolean; http?: typeof fetch; signal: AbortSignal; observations: RequestObservation[];
}) {
  let budgetExceeded = false;
  const started = new Map<RequestObservation, number>();
  const snapshot = () => {
    const now = performance.now();
    return opts.observations.map(o => ({
      ...o,
      elapsedMs: started.has(o) ? Math.round(now - started.get(o)!) : o.elapsedMs,
    }));
  };
  const server = Bun.serve({
    unix: opts.socket,
    maxRequestBodySize: 2_000_000,
    async fetch(req) {
      if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/chat/completions") return error(404, "Not found");
      if (opts.observations.length >= opts.maxRequests) {
        budgetExceeded = true;
        return error(429, "Benchmark request budget exhausted");
      }
      const t0 = performance.now();
      const obs: RequestObservation = { phase:"pending-headers", headersMs:null, status:null, route:null, fallbackAttempts:null, verified:false,
        elapsedMs:0, firstOutputMs:null, usage:null, usageSource:"missing", streamError:false };
      opts.observations.push(obs);
      started.set(obs,t0);
      const finish = (phase: RequestObservation["phase"]) => {
        obs.phase = phase;
        obs.elapsedMs = Math.round(performance.now() - t0);
        started.delete(obs);
      };
      let payload: any;
      try { payload = await req.json(); } catch { finish("invalid-request"); return error(400, "Invalid request JSON"); }
      if (payload?.model !== opts.target.model || payload.stream !== true || payload.max_tokens !== opts.maxOutputTokens) {
        finish("invalid-request"); return error(400, "Request differs from the benchmark target or budget");
      }
      // Only the gateway chooses the route. Never accept a provider supplied
      // by the sandboxed agent or forward it to another gateway by accident.
      delete payload.provider;
      if (opts.origin !== "kilo" && opts.pinProvider) payload.provider = opts.target.provider;
      try {
        const headers = { "content-type": "application/json", ...(opts.key ? { authorization: "Bearer " + opts.key } : {}) };
        const endpoint = opts.baseUrl.replace(/\/$/, "") + "/chat/completions";
        const res = opts.origin === "kilo" && !opts.http
          ? await kiloPost(endpoint,JSON.stringify(payload),opts.signal) : await (opts.http ?? fetch)(endpoint, {
          method: "POST", body: JSON.stringify(payload), headers, signal: opts.signal, redirect: "error",
        });
        obs.status = res.status;
        obs.headersMs = Math.round(performance.now() - t0);
        const expected = opts.target.provider + "/" + opts.target.model;
        const route = res.headers.get("x-routed-via");
        obs.route = route === expected ? route : route ? "(unexpected route)" : null;
        const fallbacks = res.headers.get("x-fallback-attempts");
        obs.fallbackAttempts = !fallbacks ? 0 : /^\d{1,4}$/.test(fallbacks) ? Number(fallbacks) : null;
        const kilo = opts.origin === "kilo";
        obs.verified = !kilo && res.ok && obs.route === expected && obs.fallbackAttempts === 0;
        if (!res.ok || (!kilo && !obs.verified) || !res.body || !res.headers.get("content-type")?.includes("text/event-stream")) {
          if (res.ok) obs.verified = false;
          void res.body?.cancel().catch(() => {});
          finish(!res.ok ? "http-error" : !kilo && obs.route !== expected || obs.fallbackAttempts !== 0
            ? "route-error" : "protocol-error");
          return error(res.ok ? 502 : res.status, res.ok ? "Unexpected route or response type" : "Upstream HTTP error");
        }
        obs.phase = "streaming";
        const decoder = new TextDecoder();
        let pending = "";
        let bytes = 0;
        const reader = res.body.getReader();
        let sawModel = false, sawProvider = false, inconsistent = false, sawTerminal = false, sawDone = false;
        const inspect = (line: string) => {
          if (line.startsWith("data:") && line.slice(5).trim() === "[DONE]") sawDone = true;
          inspectChunk(line, obs, t0, opts.mode, opts.origin);
          if (!line.startsWith("data:")) return;
          let frame;
          try { frame = JSON.parse(line.slice(5).trim()); } catch { return; }
          if (!frame || typeof frame !== "object") return;
          if (Array.isArray(frame.choices) && frame.choices.some((x: any) => x?.finish_reason)) sawTerminal = true;
          if (!kilo) return;
          if (typeof frame.model === "string") {
            sawModel = true;
            if (frame.model !== opts.target.model) inconsistent = true;
          }
          if (typeof frame.provider === "string") {
            sawProvider = true;
            if (frame.provider.toLowerCase() !== opts.target.provider.toLowerCase()) inconsistent = true;
          }
          // Anonymous calls cannot be billed; an observed nonzero charge makes
          // the advertised free offer unverifiable for this report.
          if (typeof frame.usage?.cost === "number" && frame.usage.cost !== 0) inconsistent = true;
          obs.verified = sawModel && sawProvider && !inconsistent && obs.fallbackAttempts === 0;
          obs.route = obs.verified ? expected : inconsistent ? "(unexpected route)" : null;
        };
        const completionPhase = (): RequestObservation["phase"] => {
          if (inconsistent || obs.fallbackAttempts !== 0 || !obs.verified) return "route-error";
          return obs.streamError || !sawTerminal ? "stream-error" : "complete";
        };
        const finishStream = () => {
          if (!started.has(obs)) return;
          const phase = completionPhase();
          if (phase === "stream-error") obs.streamError = true;
          finish(phase);
        };
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            try {
              const chunk = await reader.read();
              if (chunk.done) {
                pending += decoder.decode();
                if (pending) inspect(pending);
                finishStream();
                controller.close(); return;
              }
              bytes += chunk.value.byteLength;
              if (bytes > 8_000_000) throw new Error("Response limit");
              pending += decoder.decode(chunk.value, { stream:true });
              const lines = pending.split("\n");
              pending = lines.pop()!;
              for (const line of lines) inspect(line);
              if (inconsistent) throw new Error("Unexpected upstream identity or pricing");
              controller.enqueue(chunk.value);
              if (sawDone) {
                finishStream();
                controller.close();
                void reader.cancel().catch(() => {});
              }
            } catch {
              if (started.has(obs)) {
                obs.streamError = true;
                finish(inconsistent ? "route-error" : "stream-error");
              }
              await reader.cancel().catch(() => {});
              controller.error(new Error("Benchmark stream interrupted"));
            }
          },
          async cancel(reason) {
            // FreeHand may close a successful stream as soon as it sees DONE.
            if (started.has(obs)) {
              obs.streamError ||= !sawTerminal;
              finishStream();
            }
            await reader.cancel(reason).catch(() => {});
          },
        });
        return new Response(body, { headers: { "content-type": "text/event-stream" } });
      } catch {
        finish("transport-error");
        return error(502, "Benchmark upstream unavailable");
      }
    },
  });
  return { server, budgetExceeded: () => budgetExceeded, snapshot };
}
