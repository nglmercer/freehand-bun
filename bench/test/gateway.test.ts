import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { RequestObservation } from "../runner/contracts";
import { mockTargets } from "../runner/mock";
import { startGateway } from "../runner/gateway";

test("local relay pins model and actual route, enforces budget, and never returns upstream secrets", async () => {
  const dir = mkdtempSync(tmpdir()+"/fhb-test-");
  const socket = dir+"/api.sock";
  const db: RequestObservation[] = [];
  let count = 0;
  const target = mockTargets[0];
  const upstream = Bun.serve({hostname:"127.0.0.1",port:0, async fetch(req) {
    count++;
    const payload = await req.json() as {model:string;provider?:string};
    expect(payload.provider).toBe(target.provider);
    expect(req.headers.get("authorization")).toBe("Bearer fixture-key");
    const route = count === 1 ? "wrong/model" : target.provider+"/"+target.model;
    return new Response('data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n',{
      headers:{"content-type":"text/event-stream","x-routed-via":route,"x-test-secret":"fixture-key"},
    });
  }});
  const proxy = startGateway({ socket, mode:"live",key:"fixture-key", baseUrl:upstream.url.origin+"/v1",
    target,pinProvider:true,maxRequests:3,maxOutputTokens:64,observations:db,signal:AbortSignal.timeout(5_000) });
  const post = (model: string) => fetch("http://benchmark.local/v1/chat/completions",{
    unix:socket,method:"POST",body:JSON.stringify({model,provider:"agent-chose-this",stream:true,max_tokens:64}),
  });
  try {
    expect(existsSync(socket)).toBe(true);
    expect((await post("other")).status).toBe(400);
    expect(count).toBe(0);
    const mismatch = await post(target.model);
    expect(mismatch.status).toBe(502);
    expect(await mismatch.text()).not.toContain("wrong/model");
    const ok = await post(target.model);
    expect(ok.status).toBe(200);
    expect(ok.headers.has("x-test-secret")).toBe(false);
    expect(await ok.text()).toContain("[DONE]");
    const capped = await post(target.model);
    expect(capped.status).toBe(429);
    expect(proxy.budgetExceeded()).toBe(true);
    expect(count).toBe(2);
    expect(db.map(x=>x.verified)).toEqual([false,false,true]);
    expect(db[2].usage).toEqual({input:3,output:2,cachedInput:null,cacheWrite:null});
  } finally {
    await proxy.server.stop(true);
    await upstream.stop(true);
    rmSync(dir,{force:true,recursive:true});
  }
});

test("a complete free stream without serving identity is retained but not ranked", async () => {
  const dir = mkdtempSync(tmpdir()+"/fhb-identity-");
  const socket = dir+"/a.sock";
  const records: RequestObservation[] = [];
  const target = mockTargets[0];
  const relay = startGateway({socket,baseUrl:"https://unused.example/v1",target,mode:"live",origin:"kilo",
    maxRequests:1,maxOutputTokens:32,signal:AbortSignal.timeout(3_000),observations:records,
    http: (async () => new Response(
      `data: ${JSON.stringify({model:target.model,choices:[{delta:{content:"ok"},finish_reason:"stop"}]})}\n\ndata: [DONE]\n\n`,
      {headers:{"content-type":"text/event-stream"}},
    )) as typeof fetch,
  });
  try {
    const result = await fetch("http://benchmark.local/v1/chat/completions",{unix:socket,method:"POST",
      body:JSON.stringify({model:target.model,max_tokens:32,stream:true})});
    expect(await result.text()).toContain("[DONE]");
    expect(relay.snapshot()[0]).toMatchObject({phase:"route-error",streamError:false,verified:false});
  } finally { await relay.server.stop(true); rmSync(dir,{recursive:true,force:true}); }
});

test("records provider wait while an upstream request is still open", async () => {
  const dir = mkdtempSync(tmpdir()+"/fhb-await-");
  const socket = dir+"/a.sock";
  const records: RequestObservation[] = [];
  const cancel = new AbortController();
  const target = mockTargets[0];
  const relay = startGateway({socket,baseUrl:"https://unused.example/v1",target,mode:"live",
    maxRequests:1,maxOutputTokens:32,signal:cancel.signal,observations:records,
    http: ((_,init) => new Promise((_,reject) => init?.signal?.addEventListener("abort",() => reject(new Error("cancelled"))))) as typeof fetch,
  });
  const result = fetch("http://benchmark.local/v1/chat/completions",{unix:socket,method:"POST",
    body:JSON.stringify({model:target.model,max_tokens:32,stream:true})});
  try {
    for (let j=0; !records.length && j<20; j++) await Bun.sleep(5);
    await Bun.sleep(15);
    expect(relay.snapshot()[0]).toMatchObject({phase:"pending-headers",status:null,headersMs:null});
    expect(relay.snapshot()[0].elapsedMs).toBeGreaterThan(0);
  } finally { cancel.abort(); await result; await relay.server.stop(true); rmSync(dir,{recursive:true,force:true}); }
});

test("terminal SSE stops the relay even when the provider keeps the socket open", async () => {
  const dir = mkdtempSync(tmpdir()+"/fhb-sse-done-");
  const socket = dir+"/a.sock";
  const records: RequestObservation[] = [];
  const target = mockTargets[0];
  let closed = false;
  const relay = startGateway({socket,baseUrl:"https://unused.example/v1",target,mode:"live",origin:"kilo",
    maxRequests:1,maxOutputTokens:32,signal:AbortSignal.timeout(1_000),observations:records,
    http: (async () => new Response(new ReadableStream({
      start(controller) {
        const frame = {model:target.model,provider:target.provider,choices:[{delta:{content:"ok"},finish_reason:"stop"}]};
        controller.enqueue(new TextEncoder().encode("data: "+JSON.stringify(frame)+"\n\ndata: [DONE]\n\n"));
      },
      cancel(){closed = true;},
    }),{headers:{"content-type":"text/event-stream"}})) as typeof fetch,
  });
  try {
    const result = await fetch("http://benchmark.local/v1/chat/completions",{unix:socket,method:"POST",
      body:JSON.stringify({model:target.model,max_tokens:32,stream:true}),signal:AbortSignal.timeout(1_000)});
    expect(await result.text()).toContain("[DONE]");
    expect(closed).toBe(true);
    expect(relay.snapshot()[0]).toMatchObject({phase:"complete",streamError:false,verified:true});
  } finally { await relay.server.stop(true); rmSync(dir,{recursive:true,force:true}); }
});
