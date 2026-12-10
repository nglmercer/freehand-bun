import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { and, desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { migrate } from "drizzle-orm/bun-sqlite/migrator";
import type { Attempt, Mode } from "../runner/contracts";
import { attempts, runs, type Report } from "./schema";

export const defaultDatabase = resolve(import.meta.dir,"../results/benchmark.sqlite");

export function benchmarkDb(filename: string) {
  if (filename !== ":memory:") {
    mkdirSync(dirname(filename),{recursive:true,mode:0o700});
    // Create privately without truncating a previously existing database.
    closeSync(openSync(filename,"a",0o600));
  }
  const sqlite = new Database(filename,{ readwrite:true, create:true, strict:true });
  try {
    sqlite.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;");
    const db = drizzle(sqlite);
    // Drizzle's SQLite migrator applies the initial schema, versioned in git.
    migrate(db,{migrationsFolder:resolve(import.meta.dir,"migrations")});
    return {
      close: () => sqlite.close(),
      start(mode: Mode) {
        const id = randomUUID();
        db.insert(runs).values({id,mode,status:"running",startedAt:new Date().toISOString()}).run();
        return id;
      },
      record(runId: string, row: Attempt) {
        db.insert(attempts).values({runId,targetId:row.target.id,taskId:row.taskId,repeat:row.repeat,
          verdict:row.verdict,elapsedMs:row.durationMs,payload:row}).run();
      },
      end(id: string, report?: Report) {
        db.update(runs).set({status:report ? "complete" : "interrupted",report:report ?? null,
          finishedAt:new Date().toISOString()}).where(and(eq(runs.id,id),eq(runs.status,"running"))).run();
      },
      readAttempts(id: string) {
        return db.select({payload:attempts.payload}).from(attempts).where(eq(attempts.runId,id))
          .orderBy(attempts.id).all().map(x => x.payload);
      },
      history() {
        return db.select({id:runs.id,mode:runs.mode,status:runs.status,
          startedAt:runs.startedAt,finishedAt:runs.finishedAt}).from(runs).orderBy(desc(runs.startedAt)).all();
      },
      report(id?: string) {
        const rows = db.select({id:runs.id,report:runs.report}).from(runs)
          .where(and(eq(runs.mode,"live"),eq(runs.status,"complete"),id ? eq(runs.id,id) : undefined))
          .orderBy(desc(runs.finishedAt)).all();
        return rows.find(x => x.report?.models.some(m => m.attempts > 0)) ?? null;
      },
    };
  } catch (err) {
    sqlite.close();
    throw err;
  }
}
