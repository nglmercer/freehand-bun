import { parseArgs } from "node:util";
import { baseUrl, isModelId, isProviderId } from "./config";

const errorCategory: Record<string, string> = {
  provider_configuration_error: "provider-configuration",
  provider_rate_limit_error: "quota",
  provider_authentication_error: "provider-auth",
  provider_payment_required: "credits-required",
  provider_endpoint_error: "provider-api-or-model-missing",
  provider_request_error: "provider-request-incompatible",
  provider_error: "provider-error",
  routing_error: "routing-policy-or-availability",
};

function httpResult(status: number, stage: "catalog" | "inference", body?: any) {
  const type = body?.error?.type;
  const upstream = body?.error?.upstream_status;
  const category = typeof type === "string" && Object.hasOwn(errorCategory,type) ? errorCategory[type]
    : status === 401 || status === 403 ? "proxy-auth-or-policy"
    : status === 429 ? "quota"
    : status === 404 || status === 405 || status === 501 ? "proxy-api-or-model-missing"
    : "proxy-http-error";
  return { ok:false, stage, category, status,
    upstreamStatus:Number.isInteger(upstream) && upstream >= 400 && upstream <= 599 ? upstream : null };
}

async function readJson(res: Response): Promise<any> {
  if (!res.headers.get("content-type")?.includes("application/json") || !res.body) {
    void res.body?.cancel().catch(() => {});
    return null;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0, text = "";
  try {
    while (true) {
      const {done,value} = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4_000_000) return null;
      text += decoder.decode(value,{stream:true});
    }
    return JSON.parse(text + decoder.decode());
  } catch { return null; }
  finally { void reader.cancel().catch(() => {}); }
}

async function readProbeStream(res: Response) {
  if (!res.body || !res.headers.get("content-type")?.includes("text/event-stream")) {
    void res.body?.cancel().catch(() => {});
    return {category:"streaming-api-not-verified"};
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "", content = "", bytes = 0, done = false, terminal = false;
  const toolCalls = new Map<number,{ type:string; function:{name:string; arguments:string} }>();
  try {
    while (!done) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.byteLength;
      if (bytes > 1_000_000) return {category:"probe-stream-too-large"};
      buffer += decoder.decode(item.value,{stream:true});
      let boundary: number;
      while ((boundary = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0,boundary).trimEnd();
        buffer = buffer.slice(boundary+1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") { done = true; break; }
        let frame;
        try { frame = JSON.parse(data); } catch { return {category:"invalid-stream"}; }
        if (frame?.error) return {category:"provider-stream-error"};
        const choice = Array.isArray(frame?.choices) ? frame.choices.find((x:any) => x?.index === 0) : null;
        if (choice?.finish_reason) terminal = true;
        if (typeof choice?.delta?.content === "string") content += choice.delta.content;
        for (const part of Array.isArray(choice?.delta?.tool_calls) ? choice.delta.tool_calls : []) {
          if (!Number.isSafeInteger(part?.index) || part.index < 0) continue;
          const call = toolCalls.get(part.index) ?? {type:"function",function:{name:"",arguments:""}};
          if (typeof part.type === "string") call.type = part.type;
          if (typeof part.function?.name === "string") call.function.name += part.function.name;
          if (typeof part.function?.arguments === "string") call.function.arguments += part.function.arguments;
          toolCalls.set(part.index,call);
        }
      }
    }
    return done && terminal ? {message:{content,tool_calls:[...toolCalls.values()]}}
      : {category:"incomplete-stream"};
  } finally { void reader.cancel().catch(() => {}); }
}

export async function probeDeployment(opts: {
  url: string; key: string; provider: string; model: string; tools: boolean; stream?: boolean; timeoutMs?: number; http?: typeof fetch;
}) {
  const {provider, model, tools, stream = false} = opts;
  if (!isProviderId(provider) || !isModelId(model)) throw new Error("Choose an exact --provider and --model");
  const url = baseUrl(opts.url);
  const http = opts.http ?? fetch;
  const route = provider + "/" + model;
  const headers = {"authorization":"Bearer " + opts.key, "content-type":"application/json"};
  const started = performance.now();
  let stage: "catalog" | "inference" = "catalog";
  const signal = AbortSignal.timeout(opts.timeoutMs ?? 30_000);
  try {
    const cat = await http(url+"/models",{headers,redirect:"error",signal});
    const catalog = await readJson(cat);
    if (!cat.ok) return httpResult(cat.status,"catalog",catalog);
    if (!Array.isArray(catalog?.data)) return {ok:false,stage,category:"malformed-catalog"};
    const deployments = catalog.data.filter((x:any) => x?.id === model);
    if (deployments.filter((x:any) => x.owned_by === provider).length !== 1) {
      return {ok:false,stage,category:"deployment-not-configured"};
    }
    const pin = catalog.provider_selection === true;
    if (!pin && deployments.length !== 1) return {ok:false,stage,category:"provider-selection-api-missing"};

    stage = "inference";
    const body = {
      model, ...(pin ? {provider} : {}), stream, max_tokens:96,
      messages:[{role:"user",content:tools ? "Call benchmark_probe with value 7." : "Reply with the word pong."}],
      ...(tools ? {
        tools:[{type:"function",function:{name:"benchmark_probe",description:"Return a test value.",
          parameters:{type:"object",properties:{value:{type:"integer"}},required:["value"]}}}],
        tool_choice:{type:"function",function:{name:"benchmark_probe"}},
      } : {}),
    };
    const res = await http(url+"/chat/completions",{method:"POST",headers,body:JSON.stringify(body),redirect:"error",signal});
    if (!res.ok) return httpResult(res.status,"inference",await readJson(res));
    if (res.headers.get("x-routed-via") !== route || ![null,"0"].includes(res.headers.get("x-fallback-attempts"))) {
      void res.body?.cancel().catch(() => {});
      return {ok:false,stage,category:"route-not-verified"};
    }
    const result = stream ? await readProbeStream(res) : await readJson(res);
    if (stream && result.category) return {ok:false,stage,category:result.category};
    const message = stream ? result.message : result?.choices?.[0]?.message;
    if (tools) {
      const call = Array.isArray(message?.tool_calls) && message.tool_calls.find((c:any) =>
        c?.type === "function" && c.function?.name === "benchmark_probe");
      let value;
      try { value = JSON.parse(call?.function?.arguments).value; } catch {}
      if (value !== 7) return {ok:false,stage,category:"tool-call-not-verified"};
    } else if (typeof message?.content !== "string" || !message.content.trim()) {
      return {ok:false,stage,category:"empty-or-invalid-response"};
    }
    return {ok:true,stage,category:"verified",status:res.status,route,elapsedMs:Math.round(performance.now()-started)};
  } catch {
    return {ok:false,stage,category:signal.aborted ? "timeout" : "connection-error"};
  }
}

if (import.meta.main) {
  const {values:v} = parseArgs({args:process.argv.slice(2).filter((x,i) => x!=="--" || i!==0),
    options:{"base-url":{type:"string"},provider:{type:"string"},model:{type:"string"},
      "allow-live":{type:"boolean"},tools:{type:"boolean"},stream:{type:"boolean"},help:{type:"boolean"}}});
  const usage = "bun run bench:probe -- --base-url URL/v1 --provider PLATFORM --model EXACT_ID --allow-live [--tools] [--stream]";
  if (v.help) console.log(usage);
  else try {
    const key = process.env.FREELLMAPI_API_KEY;
    if (!v["allow-live"] || !v["base-url"] || !key || !v.provider || !v.model) {
      throw new Error(usage + "\nSet FREELLMAPI_API_KEY in the environment. Live probes may use credits.");
    }
    const result = await probeDeployment({url:v["base-url"],key,provider:v.provider,model:v.model,tools:!!v.tools,stream:!!v.stream});
    console.log(JSON.stringify({provider:v.provider,model:v.model,check:v.tools ? "tool" : "text",stream:!!v.stream,...result},null,2));
    process.exitCode = result.ok ? 0 : 1;
  } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exitCode = 2; }
}
