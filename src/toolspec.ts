import { runtime } from "./state";
import type { JsonObject } from "./types";

const META_PROPERTIES: JsonObject = {
  summary: {
    type: "string",
    description: "A concise summary, usually ten words or fewer, of what this action does.",
  },
  security_risk: {
    type: "string",
    enum: ["LOW", "MEDIUM", "HIGH"],
    description: "Your assessment of the security risk of this action.",
  },
};

export const TERMINAL_TOOL_SPEC: JsonObject = {
  type: "function",
  name: "terminal",
  description:
    "Execute commands in persistent shell sessions. Shell state such as working directory and environment persists within each session. Commands time out softly: after timeout the process may continue running, and you can poll it with an empty command, send input with is_input=true, send keys such as C-c, C-d or C-z, or reset the terminal. Run one command per terminal session action; independent commands may run in parallel sessions.",
  parameters: {
    type: "object",
    properties: {
      command: {
        type: "string",
        description:
          "The shell command to execute. Use an empty string to poll output from the previous running command. When is_input is true, this is input to the running process or a special key such as C-c, C-d, C-z, ENTER, TAB, ESC, BS, UP, DOWN, LEFT, RIGHT, HOME, END, PGUP or PGDN.",
      },
      is_input: {
        type: "boolean",
        default: false,
        description: "If true, send command as input to the currently running process instead of starting a new command.",
      },
      timeout: {
        type: "number",
        minimum: 0,
        description: "Maximum seconds to wait in this action. This is a soft timeout: the process is not killed merely because this timeout expires.",
      },
      reset: {
        type: "boolean",
        default: false,
        description: "Reset all persistent terminal sessions. Environment variables and working-directory changes are lost.",
      },
      ...META_PROPERTIES,
    },
    required: ["command"],
    additionalProperties: false,
  },
};

export const FILE_EDITOR_TOOL_SPEC: JsonObject = {
  type: "function",
  name: "file_editor",
  description:
    "View, create and edit plain-text files. `view` shows a file with line numbers or lists a directory up to two levels deep. `create` writes a new file. `str_replace` replaces one unique verbatim string. `insert` inserts text after a 1-based line number. `undo_edit` reverts the most recent edit to the same path. Paths must be absolute.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", enum: ["view", "create", "str_replace", "insert", "undo_edit"] },
      path: { type: "string", description: "Absolute path to the file or directory." },
      file_text: { type: "string", description: "Content for the `create` command." },
      old_str: { type: "string", description: "Unique verbatim string to replace." },
      new_str: { type: "string", description: "Replacement string, or text inserted by `insert`." },
      insert_line: { type: "integer", minimum: 0, description: "Insert after this 1-based line number; 0 inserts at the start." },
      view_range: {
        type: "array",
        items: { type: "integer" },
        minItems: 2,
        maxItems: 2,
        description: "Optional inclusive line range for `view`; use [start, -1] for end of file.",
      },
      ...META_PROPERTIES,
    },
    required: ["command", "path"],
    additionalProperties: false,
  },
};

export const TASK_TRACKER_TOOL_SPEC: JsonObject = {
  type: "function",
  name: "task_tracker",
  description:
    "Persist and inspect a structured task plan for the current conversation. Use `view` before changing the plan, then `plan` with the complete replacement task list.",
  parameters: {
    type: "object",
    properties: {
      command: { type: "string", enum: ["view", "plan"], default: "view" },
      task_list: {
        type: "array",
        items: {
          type: "object",
          properties: {
            title: { type: "string" },
            notes: { type: "string", default: "" },
            status: { type: "string", enum: ["todo", "in_progress", "done"], default: "todo" },
          },
          required: ["title"],
          additionalProperties: false,
        },
        description: "Complete task list required when command is `plan`.",
      },
      ...META_PROPERTIES,
    },
    required: ["command"],
    additionalProperties: false,
  },
};

export const FINISH_TOOL_SPEC: JsonObject = {
  type: "function",
  name: "finish",
  description:
    "Signal completion of the task. Use when the task is complete or when you cannot proceed. The message should summarize what was done, important results, and any next steps or missing information.",
  parameters: {
    type: "object",
    properties: {
      message: { type: "string", description: "Final message for the user." },
      ...META_PROPERTIES,
    },
    required: ["message"],
    additionalProperties: false,
  },
};

export const CORE_TOOL_SPECS: JsonObject[] = [
  TERMINAL_TOOL_SPEC,
  FILE_EDITOR_TOOL_SPEC,
  TASK_TRACKER_TOOL_SPEC,
  FINISH_TOOL_SPEC,
];

const BASH_ONLY_SPEC: JsonObject = {
  name: "bash",
  description: "Run one shell command and return its output. Each command has its own process.",
  parameters: {
    type: "object", required: ["command"], additionalProperties: false,
    properties: {
      command: { type: "string" },
      timeout_s: { type: "number", minimum: 1, maximum: 86400,
        description: "Seconds to wait for the command before terminating it." },
    },
  },
};

function exposedTools() {
  return runtime.cfg.tool_profile === "bash-only" ? [BASH_ONLY_SPEC] : CORE_TOOL_SPECS;
}

export function responsesToolSchemas(): JsonObject[] {
  return exposedTools().map((tool) => ({
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  }));
}

export function chatToolSchemas(): JsonObject[] {
  return exposedTools().map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}
