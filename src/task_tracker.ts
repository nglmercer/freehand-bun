import fs from "node:fs";
import { taskTrackerPath } from "./constants";
import { writeJsonAtomic } from "./storage";
import type { JsonObject, ToolExecutionResult } from "./types";

type TaskItem = {
  title: string;
  notes: string;
  status: "todo" | "in_progress" | "done";
};

const STATUS_ALIASES: Record<string, TaskItem["status"]> = {
  pending: "todo",
  to_do: "todo",
  completed: "done",
  complete: "done",
};

function normalizeStatus(value: unknown): TaskItem["status"] | null {
  if (typeof value !== "string") return "todo";
  const normalized = value.trim().toLowerCase().replaceAll("-", "_").replaceAll(" ", "_");
  if (["todo", "in_progress", "done"].includes(normalized)) return normalized as TaskItem["status"];
  return STATUS_ALIASES[normalized] || null;
}

function normalizeTask(value: any): TaskItem | null {
  if (!value || typeof value !== "object" || typeof value.title !== "string" || value.title.trim().length === 0) return null;
  const status = normalizeStatus(value.status ?? "todo");
  if (!status) return null;
  return {
    title: value.title,
    notes: typeof value.notes === "string" ? value.notes : "",
    status,
  };
}

function loadTasks(): TaskItem[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(taskTrackerPath, "utf8"));
    if (!Array.isArray(parsed.task_list)) return [];
    return parsed.task_list.map(normalizeTask).filter((task: TaskItem | null): task is TaskItem => task !== null);
  } catch {
    return [];
  }
}

function saveTasks(tasks: TaskItem[]): void {
  writeJsonAtomic(taskTrackerPath, { task_list: tasks });
}

function formatTasks(tasks: TaskItem[]): string {
  if (tasks.length === 0) return "No tasks in the list.";
  const icons = { todo: "[ ]", in_progress: "[~]", done: "[x]" };
  const lines = tasks.map((task, index) => {
    const notes = task.notes ? `\n   Notes: ${task.notes}` : "";
    return `${icons[task.status]} ${index + 1}. ${task.title}${notes}`;
  });
  return `# Task List\n\n${lines.join("\n")}`;
}

function result(text: string, command: string, tasks: TaskItem[], isError = false): ToolExecutionResult {
  return {
    text: isError ? `[error] ${text}` : text,
    isError,
    observation: {
      kind: "TaskTrackerObservation",
      command,
      task_list: tasks,
      is_error: isError,
      content: text,
    },
  };
}

export async function runTaskTrackerTool(args: JsonObject): Promise<ToolExecutionResult> {
  const command = String(args.command || "view");
  if (command === "view") {
    const tasks = loadTasks();
    if (tasks.length === 0) return result('No task list found. Use the "plan" command to create one.', command, tasks);
    return result(formatTasks(tasks), command, tasks);
  }
  if (command !== "plan") {
    return result(`Unknown command: ${command}. Supported commands are "view" and "plan".`, command || "unknown", [], true);
  }
  if (!Array.isArray(args.task_list)) return result("task_list is required for the plan command.", command, [], true);
  const tasks: TaskItem[] = [];
  for (const [index, raw] of args.task_list.entries()) {
    const task = normalizeTask(raw);
    if (!task) return result(`task_list item ${index + 1} is invalid; title is required and status must be todo, in_progress or done.`, command, [], true);
    tasks.push(task);
  }
  saveTasks(tasks);
  return result(`Task list has been updated with ${tasks.length} item(s).\n\n${formatTasks(tasks)}`, command, tasks);
}
