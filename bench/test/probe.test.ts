import { expect, test } from "bun:test";
import { probeDeployment } from "../runner/probe";

const provider = "custom:2", model = "same/model", route = provider + "/" + model;
const defaults = {url:"http://127.0.0.1:3333/v1", key:"fixture", provider, model, tools:false};
const rows = [{id:model,owned_by:"custom:1"},{id:model,owned_by:provider}];
const reply = (body:any, init?: ResponseInit) => Response.json(body,init);

test("probe fails before inference when an older proxy cannot disambiguate", async () => {
  let requests = 0;
  const http = (async () => { requests++; return reply({data:rows}); }) as unknown as typeof fetch;
  expect(await probeDeployment({...defaults,http})).toMatchObject({
    ok:false,stage:"catalog",category:"provider-selection-api-missing",
  });
  expect(requests).toBe(1);
});

test("probe verifies the exact provider and real tool call with no fallback", async () => {
  let posts = 0;
  const http = (async (url:string, init:RequestInit) => {
    if (url.endsWith("/models")) return reply({data:rows,provider_selection:true});
    expect(url.endsWith("/chat/completions")).toBe(true);
    posts++;
    const request = JSON.parse(String(init.body));
    expect(request.provider).toBe(provider);
    expect(request.model).toBe(model);
    expect(request.tools[0].function.name).toBe("benchmark_probe");
    return reply({choices:[{message:{tool_calls:[{type:"function",function:{name:"benchmark_probe",arguments:'{"value":7}'}}]}}]},
      {headers:{"x-routed-via":route}});
  }) as unknown as typeof fetch;
  expect(await probeDeployment({...defaults,tools:true,http})).toMatchObject({ok:true,route});
  expect(posts).toBe(1);
});

test("probe distinguishes forwarded quota, auth, missing API, and missing configuration", async () => {
  for (const [type,status,upstreamStatus,category] of [
    ["provider_rate_limit_error",429,429,"quota"],
    ["provider_authentication_error",502,401,"provider-auth"],
    ["provider_endpoint_error",502,404,"provider-api-or-model-missing"],
    ["provider_configuration_error",503,null,"provider-configuration"],
  ] as const) {
    const http = (async (url:string) => url.endsWith("/models") ? reply({data:rows,provider_selection:true})
      : reply({error:{type,message:"do not print this",upstream_status:upstreamStatus}},{status})) as unknown as typeof fetch;
    const result = await probeDeployment({...defaults,http});
    expect(result).toMatchObject({ok:false,status,upstreamStatus,category});
    expect(JSON.stringify(result)).not.toContain("do not print this");
  }
});

test("probe rejects misattributed success on both new and legacy proxy", async () => {
  for (const pin of [true,false]) {
    const http = (async (url:string, init:RequestInit) => {
      if (url.endsWith("/models")) return reply({data:[rows[1]],provider_selection:pin});
      expect(JSON.parse(String(init.body)).provider).toBe(pin ? provider : undefined);
      return reply({choices:[{message:{content:"pong"}}]},{headers:{"x-routed-via":"custom:1/same/model"}});
    }) as unknown as typeof fetch;
    expect(await probeDeployment({...defaults,http})).toMatchObject({ok:false,category:"route-not-verified"});
  }
});

test("streaming probe verifies split tool calls only with a clean terminal marker", async () => {
  for (const done of [true,false]) {
    const http = (async (url:string, init:RequestInit) => {
      if (url.endsWith("/models")) return reply({data:rows,provider_selection:true});
      expect(JSON.parse(String(init.body)).stream).toBe(true);
      const frames = [
        {choices:[{index:0,delta:{tool_calls:[{index:0,type:"function",function:{name:"benchmark_probe",arguments:'{"value":'}}]}}]},
        {choices:[{index:0,delta:{tool_calls:[{index:0,function:{arguments:"7}"}}]},finish_reason:"tool_calls"}]},
      ];
      return new Response(frames.map(f => "data: "+JSON.stringify(f)+"\n\n").join("")+(done ? "data: [DONE]\n\n" : ""),
        {headers:{"x-routed-via":route,"content-type":"text/event-stream"}});
    }) as unknown as typeof fetch;
    expect(await probeDeployment({...defaults,tools:true,stream:true,http})).toMatchObject({
      ok:done, category:done ? "verified" : "incomplete-stream",
    });
  }
});
