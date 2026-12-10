import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import type { Attempt, Mode } from "../runner/contracts";
import type { leaderboard } from "../runner/summary";

export type Report = ReturnType<typeof leaderboard>;
export const runs = sqliteTable("runs", {
  id: text("id").primaryKey(),
  mode: text("mode").$type<Mode>().notNull(),
  status: text("status").$type<"running" | "complete" | "interrupted">().notNull(),
  startedAt: text("started_at").notNull(),
  finishedAt: text("finished_at"),
  report: text("report", { mode:"json" }).$type<Report>(),
}, table => [index("runs_mode_finished").on(table.mode, table.status, table.finishedAt)]);

export const attempts = sqliteTable("attempts", {
  id: integer("id").primaryKey({ autoIncrement:true }),
  runId: text("run_id").notNull().references(() => runs.id, { onDelete:"cascade" }),
  targetId: text("target_id").notNull(),
  taskId: text("task_id").notNull(),
  repeat: integer("repeat").notNull(),
  verdict: text("verdict").$type<Attempt["verdict"]>().notNull(),
  elapsedMs: integer("elapsed_ms").notNull(),
  payload: text("payload", { mode:"json" }).$type<Attempt>().notNull(),
}, table => [uniqueIndex("attempt_once").on(table.runId, table.targetId, table.taskId, table.repeat)]);
