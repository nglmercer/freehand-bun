CREATE TABLE runs (
  id text PRIMARY KEY NOT NULL,
  mode text NOT NULL CHECK (mode IN ('mock','proxy-mock','live')),
  status text NOT NULL CHECK (status IN ('running','complete','interrupted')),
  started_at text NOT NULL,
  finished_at text,
  report text
);
--> statement-breakpoint
CREATE INDEX runs_mode_finished ON runs (mode,status,finished_at);
--> statement-breakpoint
CREATE TABLE attempts (
  id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
  run_id text NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  target_id text NOT NULL,
  task_id text NOT NULL,
  repeat integer NOT NULL CHECK (repeat > 0),
  verdict text NOT NULL,
  elapsed_ms integer NOT NULL CHECK (elapsed_ms >= 0),
  payload text NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX attempt_once ON attempts (run_id,target_id,task_id,repeat);
