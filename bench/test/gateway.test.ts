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
  const upstream = Bun.serve({hostname:"127.0.0.1",port:0, fetch(req) {
    count++;
    expect(req.headers.get("authorization")).toBe("Bearer fixture-key");
    const route = count === 1 ? "wrong/model" : target.provider+"/"+target.model;
    return new Response('data: {"choices":[],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n',{
      headers:{"content-type":"text/event-stream","x-routed-via":route,"x-test-secret":"fixture-key"},
    });
  }});
  const proxy = startGateway({ socket, mode:"live",key:"fixture-key", baseUrl:upstream.url.origin+"/v1",
    target,maxRequests:3,maxOutputTokens:64,observations:db,signal:AbortSignal.timeout(5_000) });
  const post = (model: string) => fetch("http://benchmark.local/v1/chat/completions",{
    unix:socket,method:"POST",body:JSON.stringify({model,stream:true,max_tokens:64}),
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
