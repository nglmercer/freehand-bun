import { expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { RequestObservation } from "../runner/contracts";
import { verify } from "../runner/run";
import { prepareWorkspace } from "../runner/sandbox";
import { moduleSource, tasks } from "../runner/suite";
import { scoreAttempt } from "../runner/verdict";

const response: RequestObservation = {
  status:200,verified:true,route:"p/m",phase:"complete",headersMs:15,
  fallbackAttempts:0,elapsedMs:20,firstOutputMs:18,usage:null,usageSource:"missing",streamError:false,
};
const base = {requests:[response],timedOut:false,budgetExceeded:false,
  exitCode:0,agentStatus:"done",checksPassed:1,checksTotal:4};

test("a subsequent upstream stall is not a model failure or a zero millisecond call", () => {
  const stall = {...response,status:null,verified:false,phase:"pending-headers",elapsedMs:70_000} as const;
  const actual = scoreAttempt({...base,requests:[response,stall],timedOut:true,exitCode:137});
  expect(actual).toEqual({verdict:"infra-error",attribution:"upstream-headers",ranked:false});
  expect(scoreAttempt({...base,requests:[{...response,phase:"streaming"}],timedOut:true}).attribution)
    .toBe("upstream-stream");
  expect(scoreAttempt({...base,requests:[{...response,phase:"http-error",status:429}]}).attribution)
    .toBe("upstream-http");
});

test("distinguishes agent timeout and budget from correct output at the deadline", () => {
  expect(scoreAttempt({...base,timedOut:true,exitCode:137})).toMatchObject({verdict:"timeout",attribution:"agent-timeout",ranked:true});
  expect(scoreAttempt({...base,timedOut:true,exitCode:137,checksPassed:4})).toMatchObject({verdict:"pass",ranked:true});
  expect(scoreAttempt({...base,agentStatus:"stopped_max_turns"}).attribution).toBe("agent-budget");
  expect(scoreAttempt({...base,requests:[{...response,phase:"route-error"}]}).ranked).toBe(false);
  expect(scoreAttempt({...base,checksPassed:null}).attribution).toBe("verifier-unavailable");
});

test("verifier runs preserved CLI and rejects changes to the fixed adapter", async () => {
  if (process.platform !== "linux" || !Bun.which("bwrap")) return;
  const task = tasks.find(t => t.category === "CLI")!;
  const root = mkdtempSync(tmpdir()+"/fhb-grading-");
  const dir = root + "/workspace";
  try {
    prepareWorkspace(dir,moduleSource(task.solution));
    const bun = realpathSync(process.execPath);
    const proper = await verify(task,dir,bun);
    // Namespace restrictions in a unit test environment are reported as infra.
    if (proper.checksPassed !== null) expect(proper.checksPassed).toBe(task.checks.length);
    writeFileSync(dir+"/cli.mjs","console.log(null)");
    expect((await verify(task,dir,bun)).checksPassed).toBe(0);
  } finally { rmSync(root,{recursive:true,force:true}); }
});
