import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { benchmarkDb } from "../db/store";
import type { Attempt } from "../runner/contracts";
import { bounds } from "../runner/config";
import { mockTargets } from "../runner/mock";
import { leaderboard } from "../runner/summary";
import { suiteId, suiteVersion, tasks } from "../runner/suite";
import { isFreeToolModel } from "../runner/kilo";

test("Drizzle persists attempt and report across reopen; never exports mock or unfinished runs", () => {
  const tmp = mkdtempSync(tmpdir()+"/freehand-db-test-");
  const file = tmp+"/bench.sqlite";
  const fakeTarget = mockTargets[0];
  const row = { schemaVersion:1, mode:"live", suiteVersion, harnessRevision:"test", target:fakeTarget,
    taskId:tasks[0].id, repeat:1, startedAt:new Date().toISOString(), durationMs:120, verifierMs:7,
    verdict:"pass", ranked:true, checksPassed:4, checksTotal:4, exitCode:0, requests:[],
    usage:null, estimatedCostUsd:null, pricing:null } as const satisfies Attempt;
  const summary = (kind: "mock"|"live", rows: Attempt[]) => leaderboard({ kind,rows,tasks:tasks.slice(0,1),
    targets:[fakeTarget],settings:bounds({}),revision:"test",suiteId,suiteVersion,taskDigest:"test" });
  try {
    const db = benchmarkDb(file);
    const id = db.start("live");
    const wrong = db.start("mock");
    const interrupted = db.start("live");
    const withoutScore = db.start("live");
    db.record(id,row);
    expect(() => db.record(id,row)).toThrow();
    expect(() => db.record("missing",row)).toThrow();
    expect(db.report(id)).toBeNull();
    db.end(id,summary("live",[row]));
    db.end(wrong,summary("mock",[{...row,mode:"mock"}]));
    db.end(interrupted);
    db.end(withoutScore,summary("live",[{...row,ranked:false}]));
    db.close();
    const second = benchmarkDb(file);
    try {
      expect(second.report()?.id).toBe(id);
      expect(second.report(interrupted)).toBeNull();
      expect(second.report(wrong)).toBeNull();
      expect(second.readAttempts(id)).toEqual([row]);
      expect(second.history().find(run => run.id === interrupted)?.status).toBe("interrupted");
      expect(statSync(file).mode & 0o777).toBe(0o600);
    } finally { second.close(); }
  } finally { rmSync(tmp,{recursive:true,force:true}); }
});

test("anonymous discovery requires an explicit free model and zero listed charges", () => {
  const good = {id:"provider/name:free",isFree:true,pricing:{prompt:"0",completion:"0"},supported_parameters:["tools"]};
  expect(isFreeToolModel(good)).toBe(true);
  expect(isFreeToolModel({...good,id:"kilo-auto/free"})).toBe(false);
  expect(isFreeToolModel({...good,pricing:{...good.pricing,request:0.01}})).toBe(false);
  expect(isFreeToolModel({...good,pricing:{...good.pricing,prompt:""}})).toBe(false);
  expect(isFreeToolModel({...good,supported_parameters:[]})).toBe(false);
});
