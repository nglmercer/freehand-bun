import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runBashTool } from "../src/bash";
import { chatProvider, responsesProvider } from "../src/providers";
import { runtime } from "../src/state";

const projectRoot = path.resolve(import.meta.dir, "..");

function sse(events: Array<[string, any]>): string {
  return `${events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("")}`;
}

function responsesEventStream(item: any, status = "completed") {
  const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 2 }, output_tokens: 5, total_tokens: 15 };
  const response = { status, output: [item], usage, incomplete_details: status === "incomplete" ? { reason: "max_output_tokens" } : null };
  return sse([
    ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
    [status === "incomplete" ? "response.incomplete" : "response.completed", { type: status === "incomplete" ? "response.incomplete" : "response.completed", response }],
  ]);
}

function tempSession(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "freehand-fidelity-"));
}

function writeJson(filePath: string, value: any): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readTranscript(session: string): any {
  return JSON.parse(fs.readFileSync(path.join(session, "transcript.json"), "utf8"));
}

function readResult(session: string): string {
  return fs.readFileSync(path.join(session, "log", "result.md"), "utf8");
}

async function runAgent(session: string, provider: string, port: number): Promise<{ exitCode: number; output: string }> {
  writeJson(path.join(session, "config.json"), {
    model: "mock-model",
    api_base: `http://127.0.0.1:${port}/v1`,
    provider,
    api_key_env: "",
    stream: true,
    max_turns: 8,
    bash_timeout_s: 2,
    status_line: true,
  });
  if (!fs.existsSync(path.join(session, "task.md"))) fs.writeFileSync(path.join(session, "task.md"), "fidelity test task\n");

  const proc = Bun.spawn(["bun", "src/agent.ts"], {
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
  return { exitCode, output: `${stdout}\n${stderr}` };
}

test("responses repair inserts a missing output after its call run", () => {
  const provider = responsesProvider();
  const items: any[] = [
    { type: "function_call", call_id: "missing", name: "bash", arguments: "{}" },
    { type: "function_call", call_id: "answered", name: "bash", arguments: "{}" },
    { type: "function_call_output", call_id: "answered", output: "ok" },
    { type: "message", role: "user", content: [] },
  ];
  expect(provider.repairToolPairs(items, "NO_RESULT")).toBe(1);
  expect(items.map((item) => item.type)).toEqual([
    "function_call",
    "function_call",
    "function_call_output",
    "function_call_output",
    "message",
  ]);
  expect(items[3].call_id).toBe("missing");
});

test("chat repair inserts missing tool messages immediately after their assistant message", () => {
  const provider = chatProvider();
  const items: any[] = [
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "missing", type: "function", function: { name: "bash", arguments: "{}" } },
        { id: "answered", type: "function", function: { name: "bash", arguments: "{}" } },
      ],
    },
    { role: "tool", tool_call_id: "answered", content: "ok" },
    { role: "user", content: "next" },
  ];
  expect(provider.repairToolPairs(items, "NO_RESULT")).toBe(1);
  expect(items.map((item) => item.role)).toEqual(["assistant", "tool", "tool", "user"]);
  expect(items[1].tool_call_id).toBe("missing");
});

test("chat harness notes are user text and reasoning is preserved", () => {
  runtime.cfg = { send_reasoning: "auto" };
  const provider = chatProvider();
  expect(provider.harnessNote("note")).toEqual({ role: "user", content: "note" });

  const digest = provider.digestJson({
    choices: [
      {
        finish_reason: "stop",
        message: {
          role: "assistant",
          content: "ok",
          reasoning_content: "why",
          reasoning_details: [{ type: "reasoning.text", text: "why", index: 0 }],
        },
      },
    ],
  });
  expect(digest.items[0].reasoning_content).toBe("why");
  expect(provider.inputItems(digest.items)[0].reasoning_details).toBeTruthy();

  runtime.cfg = { send_reasoning: false };
  const stripped = provider.inputItems(digest.items)[0];
  expect(stripped.reasoning_content).toBeUndefined();
  expect(stripped.reasoning_details).toBeUndefined();
});

test("bash writes complete large output to disk and truncates only the model result", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freehand-large-output-"));
  const outputPath = path.join(dir, "output.txt");
  const command = "python3 -c 'import sys; sys.stdout.write(\"x\"*4100000)'";
  runtime.cfg = {
    workdir: dir,
    bash_timeout_s: 5,
    tool_output_max_chars: 40000,
    shell_environment_policy: null,
  };
  const result = await runBashTool({ command, timeout_s: 5 }, outputPath);
  const raw = fs.readFileSync(outputPath, "utf8");
  expect(raw.length).toBe(`$ ${command}\n`.length + 4_100_000);
  expect(raw).not.toContain("bytes omitted here");
  expect(result).toContain("chars truncated; full output:");
  expect(result).toContain("[exit 0,");
  expect(result.length).toBeLessThan(41_000);
});

test("empty completed replies are retried instead of finishing", async () => {
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch() {
      calls += 1;
      const item = calls < 3
        ? { type: "message", role: "assistant", content: [{ type: "output_text", text: "" }] }
        : { type: "message", role: "assistant", content: [{ type: "output_text", text: "final after empty retries" }] };
      return new Response(responsesEventStream(item), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const session = tempSession();
  try {
    const run = await runAgent(session, "openai-responses", server.port);
    expect(run.exitCode).toBe(0);
    expect(calls).toBe(3);
    expect(readResult(session)).toContain("final after empty retries");
  } finally {
    server.stop(true);
  }
});

test("a refusal discards the model response and stops the turn", async () => {
  const server = Bun.serve({
    port: 0,
    async fetch() {
      const item = {
        type: "message",
        role: "assistant",
        content: [{ type: "refusal", refusal: "secret refusal text" }],
      };
      return new Response(responsesEventStream(item), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const session = tempSession();
  try {
    const run = await runAgent(session, "openai-responses", server.port);
    expect(run.exitCode).toBe(0);
    const result = readResult(session);
    expect(result).toContain("stopped_refusal");
    expect(result).toContain("nothing from that response was kept or run");
    expect(JSON.stringify(readTranscript(session).items)).not.toContain("secret refusal text");
  } finally {
    server.stop(true);
  }
});

test("an incomplete response adds a cutoff harness note and continues", async () => {
  let calls = 0;
  const server = Bun.serve({
    port: 0,
    async fetch() {
      calls += 1;
      const item = calls === 1
        ? { type: "message", role: "assistant", content: [{ type: "output_text", text: "partial" }] }
        : { type: "message", role: "assistant", content: [{ type: "output_text", text: "complete final" }] };
      return new Response(responsesEventStream(item, calls === 1 ? "incomplete" : "completed"), {
        headers: { "Content-Type": "text/event-stream" },
      });
    },
  });
  const session = tempSession();
  try {
    const run = await runAgent(session, "openai-responses", server.port);
    expect(run.exitCode).toBe(0);
    expect(calls).toBe(2);
    expect(JSON.stringify(readTranscript(session).items)).toContain("the model response was cut off");
    expect(readResult(session)).toContain("complete final");
  } finally {
    server.stop(true);
  }
});

test("mid-turn transcript edits keep newer items and are sent on the next request", async () => {
  const seen: any[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      seen.push(body.input);
      const hasToolResult = JSON.stringify(body.input || []).includes("function_call_output");
      const item = hasToolResult
        ? { type: "message", role: "assistant", content: [{ type: "output_text", text: "edit final" }] }
        : {
            type: "function_call",
            call_id: "edit-call",
            name: "bash",
            arguments: JSON.stringify({
              command: 'cp "$FREEHAND_SESSION/edit.json" "$FREEHAND_SESSION/transcript.json"',
              description: "Replace the transcript with an edited context",
            }),
          };
      return new Response(responsesEventStream(item), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const session = tempSession();
  try {
    writeJson(path.join(session, "edit.json"), {
      items: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "EDITED-CONTEXT" }] },
      ],
    });
    const run = await runAgent(session, "openai-responses", server.port);
    expect(run.exitCode).toBe(0);
    expect(seen.length).toBe(2);
    const second = JSON.stringify(seen[1]);
    expect(second).toContain("EDITED-CONTEXT");
    expect(second).toContain("edit-call");
    expect(second).toContain("loaded your edited transcript.json");
    const meta = JSON.parse(fs.readFileSync(path.join(session, ".state", "meta.json"), "utf8"));
    expect(meta.transcript_edits).toBe(1);
    expect(meta.transcript_edit_pending).toBe(false);
  } finally {
    server.stop(true);
  }
});

test("invalid transcript JSON keeps the previous context and warns the model", async () => {
  const seen: any[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      seen.push(body.input);
      const hasToolResult = JSON.stringify(body.input || []).includes("function_call_output");
      const item = hasToolResult
        ? { type: "message", role: "assistant", content: [{ type: "output_text", text: "invalid edit final" }] }
        : {
            type: "function_call",
            call_id: "bad-edit-call",
            name: "bash",
            arguments: JSON.stringify({
              command: 'printf "not json" > "$FREEHAND_SESSION/transcript.json"',
              description: "Write invalid JSON to the transcript",
            }),
          };
      return new Response(responsesEventStream(item), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const session = tempSession();
  try {
    const run = await runAgent(session, "openai-responses", server.port);
    expect(run.exitCode).toBe(0);
    expect(seen.length).toBe(2);
    const second = JSON.stringify(seen[1]);
    expect(second).toContain("fidelity test task");
    expect(second).toContain("could not be loaded");
    expect(readResult(session)).toContain("invalid edit final");
  } finally {
    server.stop(true);
  }
});

test("an API-rejected transcript edit restores the last accepted transcript", async () => {
  const seen: any[] = [];
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      seen.push(body.input);
      if (seen.length === 1) {
        const item = {
          type: "function_call",
          call_id: "rejected-edit-call",
          name: "bash",
          arguments: JSON.stringify({
            command: 'cp "$FREEHAND_SESSION/edit.json" "$FREEHAND_SESSION/transcript.json"',
            description: "Replace the transcript with an edited context",
          }),
        };
        return new Response(responsesEventStream(item), { headers: { "Content-Type": "text/event-stream" } });
      }
      if (seen.length === 2) {
        return new Response(
          JSON.stringify({ error: { code: "invalid_request_error", message: "input[0].content is invalid" } }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: "restored final" }] };
      return new Response(responsesEventStream(item), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const session = tempSession();
  try {
    writeJson(path.join(session, "edit.json"), {
      items: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "REJECTED-EDITED-CONTEXT" }] },
      ],
    });
    const run = await runAgent(session, "openai-responses", server.port);
    expect(run.exitCode).toBe(0);
    expect(seen.length).toBe(3);
    expect(JSON.stringify(seen[1])).toContain("REJECTED-EDITED-CONTEXT");
    const third = JSON.stringify(seen[2]);
    expect(third).not.toContain("REJECTED-EDITED-CONTEXT");
    expect(third).toContain("rejected your edited transcript");
    expect(readResult(session)).toContain("restored final");
  } finally {
    server.stop(true);
  }
});
