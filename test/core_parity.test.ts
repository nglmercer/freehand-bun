import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { streamState } from "../src/client";
import { maybeCondenseContext } from "../src/condenser";
import { contextBlock, projectInstructionFiles } from "../src/context";
import { DEFAULT_CONFIG } from "../src/constants";
import { filteredEnvironment } from "../src/env";
import { executeTool, executeToolBatch } from "../src/executor";
import { runFileEditorTool } from "../src/file_editor";
import { chatProvider, responsesProvider } from "../src/providers";
import { runtime } from "../src/state";
import { runTaskTrackerTool } from "../src/task_tracker";
import { closeAllTerminalSessions, runTerminalTool } from "../src/terminal";

const projectRoot = path.resolve(import.meta.dir, "..");

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "freehand-core-test-"));
}

function configureRuntime(workdir: string): void {
  runtime.cfg = { ...DEFAULT_CONFIG, workdir, terminal_no_change_timeout_s: 2, terminal_max_sessions: 4 };
  runtime.provider = responsesProvider();
}

afterEach(() => {
  closeAllTerminalSessions();
});

test("terminal persists state, soft-times out, accepts input and runs parallel sessions", async () => {
  const dir = tempDir();
  configureRuntime(dir);
  const first = await runTerminalTool({ command: "echo first; x=41; echo x$x", timeout: 2 }, path.join(dir, "t1.txt"));
  expect(first.text).toContain("x41");
  expect(first.observation?.exit_code).toBe(0);

  const second = await runTerminalTool({ command: "echo second$x", timeout: 2 }, path.join(dir, "t2.txt"));
  expect(second.text).toContain("second41");
  expect(second.observation?.exit_code).toBe(0);

  const waiting = await runTerminalTool({ command: "read answer; echo answer:$answer", timeout: 1 }, path.join(dir, "t3.txt"));
  expect(waiting.text).toContain("timed out after 1 seconds");
  expect(waiting.observation?.exit_code).toBe(-1);

  const input = await runTerminalTool({ command: "core-input", is_input: true, timeout: 2 }, path.join(dir, "t4.txt"));
  expect(input.text).toContain("answer:core-input");
  expect(input.observation?.exit_code).toBe(0);

  const partial = await runTerminalTool({ command: "echo part-one; sleep 0.8; echo part-two", timeout: 0.3 }, path.join(dir, "t5.txt"));
  expect(partial.text).toContain("part-one");
  expect(partial.text).not.toContain("part-two");
  const completion = await runTerminalTool({ command: "", timeout: 2 }, path.join(dir, "t6.txt"));
  expect(completion.text).toContain("part-two");
  expect(completion.text).not.toContain("part-one");
  expect(completion.observation?.exit_code).toBe(0);
  const lateInput = await runTerminalTool({ command: "C-c", is_input: true, timeout: 1 }, path.join(dir, "t7.txt"));
  expect(lateInput.isError).not.toBe(true);
  expect(lateInput.observation?.exit_code).toBe(0);

  const start = Date.now();
  const [left, right] = await Promise.all([
    runTerminalTool({ command: "sleep 0.4; echo left", timeout: 3 }, path.join(dir, "tleft.txt")),
    runTerminalTool({ command: "sleep 0.4; echo right", timeout: 3 }, path.join(dir, "tright.txt")),
  ]);
  const elapsed = Date.now() - start;
  expect(left.text).toContain("left");
  expect(right.text).toContain("right");
  expect(elapsed).toBeLessThan(2500);
});

test("file editor creates, views, edits, rejects ambiguous edits and undoes", async () => {
  const dir = tempDir();
  configureRuntime(dir);
  const filePath = path.join(dir, "sample.txt");
  const created = await runFileEditorTool({ command: "create", path: filePath, file_text: "one\ntwo\nthree\n" });
  expect(created.isError).not.toBe(true);

  const viewed = await runFileEditorTool({ command: "view", path: filePath, view_range: [2, -1] });
  expect(viewed.text).toContain("     2\ttwo");
  expect(viewed.text).toContain("     3\tthree");

  const replaced = await runFileEditorTool({ command: "str_replace", path: filePath, old_str: "two", new_str: "TWO" });
  expect(replaced.isError).not.toBe(true);
  expect(fs.readFileSync(filePath, "utf8")).toContain("TWO");

  fs.writeFileSync(filePath, "same\nsame\n");
  const ambiguous = await runFileEditorTool({ command: "str_replace", path: filePath, old_str: "same", new_str: "different" });
  expect(ambiguous.isError).toBe(true);
  expect(ambiguous.text).toContain("Multiple occurrences");

  const inserted = await runFileEditorTool({ command: "insert", path: filePath, insert_line: 1, new_str: "middle" });
  expect(inserted.isError).not.toBe(true);
  expect(fs.readFileSync(filePath, "utf8")).toBe("same\nmiddle\nsame\n");
  const undo = await runFileEditorTool({ command: "undo_edit", path: filePath });
  expect(undo.isError).not.toBe(true);
  expect(fs.readFileSync(filePath, "utf8")).toBe("same\nsame\n");
});

test("task tracker persists plans and finish returns structured completion", async () => {
  const dir = tempDir();
  configureRuntime(dir);
  const planned = await runTaskTrackerTool({
    command: "plan",
    task_list: [
      { title: "implement", status: "in_progress", notes: "core" },
      { title: "verify", status: "todo" },
    ],
  });
  expect(planned.isError).not.toBe(true);
  expect(planned.text).toContain("implement");

  const viewed = await runTaskTrackerTool({ command: "view" });
  expect(viewed.observation?.task_list).toHaveLength(2);

  const finish = await executeTool(
    { callId: "finish-1", name: "finish", argumentsText: "{}" },
    { message: "core finished" },
    path.join(dir, "finish.txt"),
  );
  expect(finish.finishMessage).toBe("core finished");
});

test("resource locking serializes edits to the same file without corrupting state", async () => {
  const dir = tempDir();
  configureRuntime(dir);
  const filePath = path.join(dir, "locked.txt");
  await runFileEditorTool({ command: "create", path: filePath, file_text: "alpha\n" });
  const results = await executeToolBatch([
    {
      call: { callId: "edit-1", name: "file_editor", argumentsText: "{}" },
      args: { command: "str_replace", path: filePath, old_str: "alpha", new_str: "ALPHA" },
      outputPath: path.join(dir, "e1.txt"),
    },
    {
      call: { callId: "edit-2", name: "file_editor", argumentsText: "{}" },
      args: { command: "str_replace", path: filePath, old_str: "ALPHA", new_str: "DONE" },
      outputPath: path.join(dir, "e2.txt"),
    },
  ]);
  expect(results.every((result) => !result.isError)).toBe(true);
  expect(fs.readFileSync(filePath, "utf8")).toBe("DONE\n");
});

test("chat streaming assembles multiple independent tool calls", () => {
  const provider = chatProvider();
  const state = streamState();
  const firstArgs = JSON.stringify({ command: "echo one" });
  const secondArgs = JSON.stringify({ command: "create", path: "/tmp/x" });
  provider.digestStreamEvent(state, "message", {
    choices: [{ delta: { tool_calls: [
      { index: 0, id: "call-one", type: "function", function: { name: "terminal", arguments: firstArgs.slice(0, 12) } },
      { index: 1, id: "call-two", type: "function", function: { name: "file_", arguments: secondArgs.slice(0, 10) } },
    ] } }],
  });
  provider.digestStreamEvent(state, "message", {
    choices: [{ delta: { tool_calls: [
      { index: 0, function: { arguments: firstArgs.slice(12) } },
      { index: 1, function: { name: "editor", arguments: secondArgs.slice(10) } },
    ] }, finish_reason: "tool_calls" }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  });
  state.sawDone = true;
  const digest = provider.digestStreamDone(state);
  expect(digest.calls.map((call) => call.name)).toEqual(["terminal", "file_editor"]);
  expect(digest.calls.map((call) => call.argumentsText)).toEqual([firstArgs, secondArgs]);
});

test("automatic condensation summarizes middle context and preserves tool pairing", async () => {
  const dir = tempDir();
  let summaryHadTools: boolean | null = null;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      summaryHadTools = "tools" in body;
      expect(JSON.stringify(body.input)).toContain("Conversation items to condense");
      return Response.json({
        id: "summary-response",
        status: "completed",
        output: [
          {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "CONDENSED_FACT: earlier work is summarized" }],
          },
        ],
        usage: { input_tokens: 30, output_tokens: 8, total_tokens: 38 },
      });
    },
  });
  try {
    configureRuntime(dir);
    runtime.cfg = {
      ...runtime.cfg,
      api_base: `http://127.0.0.1:${server.port}/v1`,
      api_key_env: "",
      stream: false,
      request_max_retries: 0,
      stream_max_retries: 0,
      condenser_max_items: 10,
      condenser_keep_first: 2,
    };
    runtime.meta = { condensations: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0, total_tokens: 0, model_calls: 0, cost_usd: 0 };
    const note = (text: string) => runtime.provider.harnessNote(text);
    runtime.items = [
      runtime.provider.userMessage("original objective"),
      note("important early constraint"),
      { type: "function_call", call_id: "a", name: "terminal", arguments: "{\"command\":\"echo a\"}" },
      { type: "function_call_output", call_id: "a", output: "a result" },
      note("middle fact"),
      { type: "function_call", call_id: "b", name: "terminal", arguments: "{\"command\":\"echo b\"}" },
      { type: "function_call_output", call_id: "b", output: "b result" },
      note("tail one"),
      note("tail two"),
      { type: "function_call", call_id: "c", name: "terminal", arguments: "{\"command\":\"echo c\"}" },
      { type: "function_call_output", call_id: "c", output: "c result" },
    ];

    const condensed = await maybeCondenseContext(false);
    expect(condensed).toBe(true);
    expect(summaryHadTools).toBe(false);
    expect(runtime.items.length).toBeLessThan(11);
    expect(JSON.stringify(runtime.items[0])).toContain("original objective");
    expect(JSON.stringify(runtime.items[1])).toContain("important early constraint");
    expect(JSON.stringify(runtime.items[2])).toContain("CONDENSED_FACT");
    const condensedText = JSON.stringify(runtime.items);
    const callIndexes = runtime.items.map((item, index) => item.type === "function_call" ? index : -1).filter((index) => index >= 0);
    for (const index of callIndexes) {
      expect(runtime.items[index + 1]?.type).toBe("function_call_output");
      expect(runtime.items[index + 1]?.call_id).toBe(runtime.items[index]?.call_id);
    }
    expect(condensedText).toContain("c result");
    expect(runtime.meta.condensations).toBe(1);
  } finally {
    server.stop(true);
  }
});

function sse(events: Array<[string, any]>): string {
  return `${events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("")}`;
}

function responsesJson(text: string): any {
  return {
    id: "mock-response-json",
    status: "completed",
    output: [
      {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text }],
      },
    ],
    usage: { input_tokens: 20, output_tokens: 5, total_tokens: 25 },
  };
}

function responsesMultiEventStream(items: any[]): string {
  const usage = { input_tokens: 20, input_tokens_details: { cached_tokens: 0 }, output_tokens: 5, total_tokens: 25 };
  const response = { id: "mock-response", status: "completed", output: items, usage };
  return sse([
    ...items.map((item, output_index): [string, any] => ["response.output_item.done", { type: "response.output_item.done", output_index, item }]),
    ["response.completed", { type: "response.completed", response }],
  ]);
}

function writeJson(filePath: string, value: any): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

test("core agent executes terminal, file editor, task tracker and finish with durable events", async () => {
  const session = tempDir();
  const editedFile = path.join(session, "made-by-editor.txt");
  const seenToolNames: string[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      if (seenToolNames.length === 0 && Array.isArray(body.tools)) {
        seenToolNames.push(...body.tools.map((tool: any) => String(tool.name)));
      }
      const outputs = (JSON.stringify(body.input || []).match(/function_call_output/g) || []).length;
      let items: any[];
      if (outputs === 0) {
        items = [
          {
            type: "function_call",
            call_id: "terminal-core",
            name: "terminal",
            arguments: JSON.stringify({ command: "echo terminal-core-ok", timeout: 2, summary: "test terminal" }),
          },
          {
            type: "function_call",
            call_id: "editor-core",
            name: "file_editor",
            arguments: JSON.stringify({ command: "create", path: editedFile, file_text: "editor-core-ok\n", summary: "create test file" }),
          },
        ];
      } else if (outputs === 2) {
        items = [
          {
            type: "function_call",
            call_id: "tasks-core",
            name: "task_tracker",
            arguments: JSON.stringify({ command: "plan", task_list: [{ title: "verify core", status: "done" }] }),
          },
        ];
      } else {
        items = [
          {
            type: "function_call",
            call_id: "finish-core",
            name: "finish",
            arguments: JSON.stringify({ message: "structured core finish" }),
          },
        ];
      }
      return new Response(responsesMultiEventStream(items), { headers: { "Content-Type": "text/event-stream" } });
    },
  });

  try {
    writeJson(path.join(session, "config.json"), {
      model: "mock-model",
      api_base: `http://127.0.0.1:${server.port}/v1`,
      provider: "openai-responses",
      api_key_env: "",
      stream: true,
      max_turns: 6,
      status_line: false,
      workdir: session,
    });
    fs.writeFileSync(path.join(session, "task.md"), "core parity test\n");
    const proc = Bun.spawn(["bun", "src/agent.ts", "--json"], {
      cwd: projectRoot,
      env: { ...process.env, FREEHAND_SESSION: session },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(seenToolNames).toEqual(["terminal", "file_editor", "task_tracker", "finish"]);
    expect(fs.readFileSync(editedFile, "utf8")).toBe("editor-core-ok\n");
    const result = fs.readFileSync(path.join(session, "log", "result.md"), "utf8");
    expect(result).toContain("Status: `finished`");
    expect(result).toContain("structured core finish");
    const transcript = JSON.parse(fs.readFileSync(path.join(session, "transcript.json"), "utf8"));
    expect(JSON.stringify(transcript.items)).toContain("terminal-core-ok");
    expect(JSON.stringify(transcript.items)).toContain("structured core finish");

    const eventLines = fs.readFileSync(path.join(session, ".state", "events.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    const kinds = eventLines.map((event) => event.kind);
    expect(kinds).toContain("SystemPromptEvent");
    expect(kinds).toContain("MessageEvent");
    expect(kinds).toContain("ActionEvent");
    expect(kinds).toContain("ObservationEvent");
    expect(kinds).toContain("ConversationFinishedEvent");
    expect(eventLines.filter((event) => event.kind === "ActionEvent").map((event) => event.tool_name)).toEqual([
      "terminal",
      "file_editor",
      "task_tracker",
      "finish",
    ]);
    expect(stdout).toContain('"kind":"ActionEvent"');
    expect(stdout).toContain('"kind":"ConversationFinishedEvent"');
    const meta = JSON.parse(fs.readFileSync(path.join(session, ".state", "meta.json"), "utf8"));
    expect(meta.execution_status).toBe("finished");
  } finally {
    server.stop(true);
  }
});

test("context overflow triggers condensation and retries the model call", async () => {
  const session = tempDir();
  let condensed = false;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      const inputText = JSON.stringify(body.input || []);
      if (inputText.includes("Conversation items to condense")) {
        condensed = true;
        return Response.json(responsesJson("overflow recovery summary"));
      }
      if (!condensed) {
        return Response.json(
          { error: { code: "context_length_exceeded", message: "context length exceeded" } },
          { status: 400 },
        );
      }
      return Response.json(responsesJson("recovered after condensation"));
    },
  });
  try {
    writeJson(path.join(session, "config.json"), {
      model: "mock-model",
      api_base: `http://127.0.0.1:${server.port}/v1`,
      provider: "openai-responses",
      api_key_env: "",
      stream: false,
      max_turns: 5,
      status_line: false,
      condenser_keep_first: 1,
    });
    fs.writeFileSync(path.join(session, "task.md"), "overflow recovery test\n");
    writeJson(path.join(session, "transcript.json"), {
      items: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "overflow recovery test" }] },
        { type: "message", role: "developer", content: [{ type: "input_text", text: "old fact one" }] },
        { type: "message", role: "developer", content: [{ type: "input_text", text: "old fact two" }] },
        { type: "message", role: "developer", content: [{ type: "input_text", text: "recent tail" }] },
      ],
    });
    const proc = Bun.spawn(["bun", "src/agent.ts"], {
      cwd: projectRoot,
      env: { ...process.env, FREEHAND_SESSION: session },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [exitCode, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stderr).text(),
    ]);
    expect(stderr).toBe("");
    expect(exitCode).toBe(0);
    expect(condensed).toBe(true);
    const result = fs.readFileSync(path.join(session, "log", "result.md"), "utf8");
    expect(result).toContain("recovered after condensation");
    const transcript = JSON.parse(fs.readFileSync(path.join(session, "transcript.json"), "utf8"));
    expect(JSON.stringify(transcript.items)).toContain("overflow recovery summary");
    expect(JSON.stringify(transcript.items)).toContain("recent tail");
    const events = fs.readFileSync(path.join(session, ".state", "events.jsonl"), "utf8");
    expect(events).toContain('"kind":"CondensationEvent"');
  } finally {
    server.stop(true);
  }
});

test("SIGINT cancellation writes resumable paused state and an event", async () => {
  const session = tempDir();
  const server = Bun.serve({
    port: 0,
    async fetch() {
      return new Promise<Response>(() => {});
    },
  });
  try {
    writeJson(path.join(session, "config.json"), {
      model: "mock-model",
      api_base: `http://127.0.0.1:${server.port}/v1`,
      provider: "openai-responses",
      api_key_env: "",
      stream: false,
    });
    fs.writeFileSync(path.join(session, "task.md"), "cancellation test\n");
    const proc = Bun.spawn(["bun", "src/agent.ts"], {
      cwd: projectRoot,
      env: { ...process.env, FREEHAND_SESSION: session },
      stdout: "pipe",
      stderr: "pipe",
    });
    await new Promise((resolve) => setTimeout(resolve, 250));
    process.kill(proc.pid, "SIGINT");
    const exitCode = await proc.exited;
    expect(exitCode).toBe(130);
    const meta = JSON.parse(fs.readFileSync(path.join(session, ".state", "meta.json"), "utf8"));
    expect(meta.status).toBe("stopped_cancelled");
    expect(meta.execution_status).toBe("paused");
    expect(fs.readFileSync(path.join(session, "log", "result.md"), "utf8")).toContain("stopped_cancelled");
    expect(fs.readFileSync(path.join(session, ".state", "events.jsonl"), "utf8")).toContain("ConversationPausedEvent");
  } finally {
    server.stop(true);
  }
});

test("environment, project instructions and skills appear in the initial context", () => {
  const dir = tempDir();
  const nested = path.join(dir, "sub");
  fs.mkdirSync(path.join(dir, ".git"), { recursive: true });
  fs.mkdirSync(path.join(nested, ".agents", "skills", "demo"), { recursive: true });
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "PROJECT_RULE_ALPHA\n");
  fs.writeFileSync(
    path.join(nested, ".agents", "skills", "demo", "SKILL.md"),
    "---\nname: demo\ndescription: Use for demo tasks.\n---\nbody\n",
  );
  configureRuntime(nested);
  expect(projectInstructionFiles(nested)).toEqual([path.join(dir, "AGENTS.md")]);
  const block = contextBlock();
  expect(block).toContain("<environment>");
  expect(block).toContain(`cwd: ${nested}`);
  expect(block).toContain("git repository:");
  expect(block).toContain("PROJECT_RULE_ALPHA");
  expect(block).toContain("demo: Use for demo tasks.");
});

test("file editor preserves CRLF line endings when editing", async () => {
  const dir = tempDir();
  configureRuntime(dir);
  const filePath = path.join(dir, "crlf.txt");
  fs.writeFileSync(filePath, "hello\r\nworld\r\n");
  const result = await runFileEditorTool({ command: "str_replace", path: filePath, old_str: "world", new_str: "CORE" });
  expect(result.isError).not.toBe(true);
  expect(fs.readFileSync(filePath, "utf8")).toBe("hello\r\nCORE\r\n");
});

test("project instruction symlinks escaping the repository are ignored", () => {
  const dir = tempDir();
  const outside = path.join(dir, "outside-secret.md");
  const repo = path.join(dir, "repo");
  fs.mkdirSync(path.join(repo, ".git"), { recursive: true });
  fs.writeFileSync(outside, "SHOULD_NOT_LOAD");
  fs.symlinkSync(outside, path.join(repo, "AGENTS.md"));
  expect(projectInstructionFiles(repo)).toEqual([]);
  configureRuntime(repo);
  expect(contextBlock()).not.toContain("SHOULD_NOT_LOAD");
});

test("default terminal environment strips credential-like variables without stripping author metadata", () => {
  process.env.FREEHAND_TEST_PASSWORD = "secret";
  process.env.FREEHAND_TEST_AUTH = "secret";
  process.env.FREEHAND_TEST_CREDENTIALS = "secret";
  process.env.GIT_AUTHOR_NAME = "freehand-test";
  try {
    const env = filteredEnvironment(null);
    expect(env.FREEHAND_TEST_PASSWORD).toBeUndefined();
    expect(env.FREEHAND_TEST_AUTH).toBeUndefined();
    expect(env.FREEHAND_TEST_CREDENTIALS).toBeUndefined();
    expect(env.GIT_AUTHOR_NAME).toBe("freehand-test");
  } finally {
    delete process.env.FREEHAND_TEST_PASSWORD;
    delete process.env.FREEHAND_TEST_AUTH;
    delete process.env.FREEHAND_TEST_CREDENTIALS;
    delete process.env.GIT_AUTHOR_NAME;
  }
});

test("fresh terminal initialization cannot be mistaken for command completion", async () => {
  const dir = tempDir();
  configureRuntime(dir);
  for (let index = 0; index < 4; index += 1) {
    const result = await runTerminalTool({ command: `printf FAST_INIT_${index}`, reset: true, timeout: 2 }, path.join(dir, `fast${index}.txt`));
    expect(result.text).toContain(`FAST_INIT_${index}`);
    expect(result.observation?.exit_code).toBe(0);
  }
});

test("terminal output retention is capped so runaway output cannot fill disk", async () => {
  const dir = tempDir();
  configureRuntime(dir);
  runtime.cfg.terminal_max_output_bytes = 32768;
  const outputPath = path.join(dir, "flood.txt");
  const flooded = await runTerminalTool({ command: "yes FLOOD", timeout: 1 }, outputPath);
  expect(flooded.observation?.timeout).toBe(true);
  expect(fs.readFileSync(outputPath, "utf8")).toContain("terminal output truncated at 32768 bytes");
  expect(fs.statSync(outputPath).size).toBeLessThan(40000);
  const stopped = await runTerminalTool({ command: "C-c", is_input: true, timeout: 2 }, path.join(dir, "flood-stop.txt"));
  expect(stopped.observation?.exit_code).toBe(130);
});
