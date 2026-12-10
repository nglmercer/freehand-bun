import { expect, test } from "bun:test";
import { isDeepStrictEqual } from "node:util";
import type { Attempt, Rate, RequestObservation } from "../runner/contracts";
import { baseUrl, bounds, readTargets } from "../runner/config";
import { inspectChunk, readUsage } from "../runner/gateway";
import { mockTargets } from "../runner/mock";
import { order } from "../runner/run";
import { estimateCost, leaderboard, percentile } from "../runner/summary";
import { moduleSource, suiteId, suiteVersion, tasks } from "../runner/suite";

const rate: Rate = { provider:"demo",model:"demo-cedar",effectiveAt:"2026-01-01",source:"fixture",
  inputPerMTok:2,cachedInputPerMTok:0.5,cacheWritePerMTok:3,outputPerMTok:4 };

test("reference solution passes each hidden case; every starter fails at least one", () => {
  for (const task of tasks) {
    const run = new Function("input", task.solution);
    const starter = new Function("input", task.starter);
    expect(task.checks.every(x => isDeepStrictEqual(run(structuredClone(x.input)),x.output))).toBe(true);
    expect(task.checks.every(x => isDeepStrictEqual(starter(structuredClone(x.input)),x.output))).toBe(false);
    expect(moduleSource(task.starter)).toContain("export function run");
  }
});
test("counts cached input only once and does not invent missing pricing", () => {
  const usage = { input:1_000_000, cachedInput:500_000,cacheWrite:100_000,output:100_000 };
  expect(estimateCost(usage,rate)).toBeCloseTo(1.75);
  expect(estimateCost(usage,{...rate,cacheWritePerMTok:undefined})).toBeNull();
  expect(estimateCost({...usage,cachedInput:1_000_000},rate)).toBeNull();
  expect(readUsage({prompt_tokens:100,completion_tokens:20,prompt_tokens_details:{cached_tokens:25}}))
    .toEqual({input:100,cachedInput:25,cacheWrite:null,output:20});
  expect(readUsage({prompt_tokens:100})).toBeNull();
  expect(estimateCost({...usage,cachedInput:null},rate)).toBeNull();
  expect(estimateCost({...usage,cachedInput:null,cacheWrite:null},{...rate,cachePolicy:"uncached-list"})).toBeCloseTo(2.4);
});
test("rejects unsafe URLs; preserves the configured API prefix", () => {
  expect(baseUrl("http://127.0.0.1:3001/v1/")).toBe("http://127.0.0.1:3001/v1");
  expect(baseUrl("https://example.test/path/v1")).toBe("https://example.test/path/v1");
  for (const url of ["http://example.test/v1","http://localhost/v1?key=x","https://owner@example.test/v1","file:///v1"]) {
    expect(() => baseUrl(url)).toThrow();
  }
  expect(() => bounds({repeats:"0"})).toThrow();
  expect(() => readTargets("bench/fixtures/rates.example.json")).toThrow();
});
test("does not overwrite provider-reported SSE usage with proxy estimates", () => {
  const record: RequestObservation = {status:200,route:"p/x",verified:true,fallbackAttempts:0,
    elapsedMs:0,firstOutputMs:null,usage:null,usageSource:"missing",streamError:false};
  const parse = (frame: unknown) => inspectChunk("data: "+JSON.stringify(frame),record,performance.now(),"live");
  parse({choices:[{delta:{role:"assistant"}}]});
  expect(record.firstOutputMs).toBeNull();
  parse({choices:[{delta:{tool_calls:[{index:0}]}}]});
  expect(record.firstOutputMs).not.toBeNull();
  parse({choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:50,completion_tokens:5}});
  expect(record.usageSource).toBe("proxy-estimate");
  parse({choices:[],usage:{prompt_tokens:100,completion_tokens:40,prompt_tokens_details:{cached_tokens:10}}});
  parse({choices:[{delta:{},finish_reason:"stop"}],usage:{prompt_tokens:50,completion_tokens:5}});
  expect(record.usage).toEqual({input:100,cachedInput:10,cacheWrite:null,output:40});
  expect(record.usageSource).toBe("provider");
  parse({error:{message:"stream interrupted"}});
  expect(record.streamError).toBe(true);
});
test("calculates cost over failed attempts and excludes incomplete models from ranking", () => {
  const target = mockTargets[0];
  const row = { schemaVersion:1, mode:"live", target, taskId:tasks[0].id, verdict:"pass", repeat:1, ranked:true,
    durationMs:1000, estimatedCostUsd:0.01, usage:{input:1,cachedInput:0,cacheWrite:0,output:2},
    requests:[] } as unknown as Attempt;
  const summary = (rows: Attempt[]) => leaderboard({
    kind:"live",rows,targets:[target],tasks:tasks.slice(0,1),settings:bounds({repeats:"2"}),revision:"abc",suiteId,suiteVersion,taskDigest:"123",
  }).models[0];
  const models = summary([row,{...row,verdict:"timeout",repeat:2,durationMs:3000,estimatedCostUsd:0.03}]);
  expect(models).toMatchObject({ranked:true,passRate:.5,medianMs:2000,p90Ms:2800,
    costPerAttemptUsd:.02,costPerSolvedUsd:.04,timeoutCount:1});
  expect(summary([row]).ranked).toBe(false);
  expect(summary([row,{...row,repeat:2,estimatedCostUsd:null}]).costPerAttemptUsd).toBeNull();
  expect(summary([row,{...row,ranked:false,verdict:"unverified"}])).toMatchObject({ranked:false,excluded:1});
  expect(percentile([],0.9)).toBeNull();
});
test("rotates targets while covering all model/task/repeat combinations", () => {
  const list = order(mockTargets,tasks,3);
  expect(list.length).toBe(108);
  const unique = new Set(list.map(x => [x.target.id,x.task.id,x.repeat].join(":")));
  expect(unique.size).toBe(108);
  expect(list[0].target.id).not.toBe(list[36].target.id);
});
