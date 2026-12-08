import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const projectRoot = path.resolve(import.meta.dir, "..");

function sse(events: Array<[string, any]>): string {
  return `${events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join("")}`;
}

function responsesEventStream(item: any) {
  const usage = { input_tokens: 10, input_tokens_details: { cached_tokens: 2 }, output_tokens: 5, total_tokens: 15 };
  const response = { status: "completed", output: [item], usage };
  return sse([
    ["response.output_item.done", { type: "response.output_item.done", output_index: 0, item }],
    ["response.completed", { type: "response.completed", response }],
  ]);
}

function chatEventStream(chunks: any[]): string {
  return `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("")}data: [DONE]\n\n`;
}

function tempSession(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "freehand-smoke-"));
}

async function runAgent(session: string, provider: string, port: number): Promise<{ exitCode: number; output: string }> {
  writeJson(path.join(session, "config.json"), {
    model: "mock-model",
    api_base: `http://127.0.0.1:${port}/v1`,
    provider,
    api_key_env: "",
    stream: true,
    max_turns: 5,
    bash_timeout_s: 2,
    status_line: true,
  });
  fs.writeFileSync(path.join(session, "task.md"), "smoke test task\n");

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

function writeJson(filePath: string, value: any): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function readResult(session: string): string {
  return fs.readFileSync(path.join(session, "log", "result.md"), "utf8");
}

function readTranscript(session: string): any {
  return JSON.parse(fs.readFileSync(path.join(session, "transcript.json"), "utf8"));
}

test("openai-responses streaming loop executes bash and finishes", async () => {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      const hasToolResult = JSON.stringify(body.input || []).includes("function_call_output");
      const item = hasToolResult
        ? { type: "message", role: "assistant", content: [{ type: "output_text", text: "responses final answer" }] }
        : {
            type: "function_call",
            call_id: "responses-call",
            name: "bash",
            arguments: JSON.stringify({ command: "echo responses-ok", description: "Print a responses smoke test message" }),
          };
      return new Response(responsesEventStream(item), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const session = tempSession();
  try {
    const run = await runAgent(session, "openai-responses", server.port);
    expect(run.exitCode).toBe(0);
    expect(readResult(session)).toContain("responses final answer");
    const transcript = readTranscript(session);
    expect(JSON.stringify(transcript.items)).toContain("responses-ok");
    expect(fs.existsSync(path.join(session, "log", "outputs", "t001_c1.txt"))).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(session).mode & 0o777).toBe(0o700);
      expect(fs.statSync(path.join(session, "transcript.json")).mode & 0o777).toBe(0o600);
    }
  } finally {
    server.stop(true);
  }
});

test("openai-chat streaming loop assembles tool calls and finishes", async () => {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      const hasToolResult = body.messages.some((message: any) => message.role === "tool");
      const usage = { prompt_tokens: 11, completion_tokens: 6, total_tokens: 17 };
      let payload: string;
      if (!hasToolResult) {
        const args = JSON.stringify({ command: "echo chat-ok", description: "Print a chat smoke test message" });
        payload = chatEventStream([
          { choices: [{ delta: { role: "assistant", tool_calls: [{ index: 0, id: "chat-call", type: "function", function: { name: "bash", arguments: args.slice(0, 20) } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(20) } }] } }] },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }], usage },
        ]);
      } else {
        payload = chatEventStream([
          { choices: [{ delta: { role: "assistant", content: "chat final answer" }, finish_reason: "stop" }], usage },
        ]);
      }
      return new Response(payload, { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const session = tempSession();
  try {
    const run = await runAgent(session, "openai-chat", server.port);
    expect(run.exitCode).toBe(0);
    expect(readResult(session)).toContain("chat final answer");
    expect(JSON.stringify(readTranscript(session).items)).toContain("chat-ok");
  } finally {
    server.stop(true);
  }
});

test("bash timeout kills the command and records the timeout", async () => {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      const hasToolResult = JSON.stringify(body.input || []).includes("function_call_output");
      const item = hasToolResult
        ? { type: "message", role: "assistant", content: [{ type: "output_text", text: "timeout final answer" }] }
        : {
            type: "function_call",
            call_id: "timeout-call",
            name: "bash",
            arguments: JSON.stringify({ command: "echo before-timeout; sleep 30", timeout_s: 1, description: "Test command timeout handling" }),
          };
      return new Response(responsesEventStream(item), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const session = tempSession();
  try {
    const run = await runAgent(session, "openai-responses", server.port);
    expect(run.exitCode).toBe(0);
    expect(JSON.stringify(readTranscript(session).items)).toContain("killed after 1s timeout");
  } finally {
    server.stop(true);
  }
});

test("HTTP 400 reasoning rejection drops reasoning items and retries", async () => {
  let calls = 0;
  let retriedWithoutReasoning = false;
  let retryHadHarnessNote = false;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      calls += 1;
      if (calls === 1) {
        return new Response(
          JSON.stringify({ error: { code: "invalid_request_error", message: "encrypted reasoning items are not supported" } }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      }
      retriedWithoutReasoning = !body.input.some((item: any) => item.type === "reasoning");
      retryHadHarnessNote = JSON.stringify(body.input).includes("removed 1 reasoning item");
      const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: "healing final answer" }] };
      return new Response(responsesEventStream(item), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const session = tempSession();
  try {
    writeJson(path.join(session, "transcript.json"), {
      items: [
        { type: "message", role: "user", content: [{ type: "input_text", text: "smoke test task" }] },
        { type: "reasoning", encrypted_content: "encrypted", summary: [] },
      ],
    });
    const run = await runAgent(session, "openai-responses", server.port);
    expect(run.exitCode).toBe(0);
    expect(calls).toBe(2);
    expect(retriedWithoutReasoning).toBe(true);
    expect(retryHadHarnessNote).toBe(true);
    expect(readResult(session)).toContain("healing final answer");
  } finally {
    server.stop(true);
  }
});

test("crash resume repairs unpaired tool calls", async () => {
  const server = Bun.serve({
    port: 0,
    async fetch() {
      const item = { type: "message", role: "assistant", content: [{ type: "output_text", text: "resume final answer" }] };
      return new Response(responsesEventStream(item), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const session = tempSession();
  try {
    fs.mkdirSync(path.join(session, ".state"), { recursive: true });
    writeJson(path.join(session, "transcript.json"), {
      items: [
        {
          type: "function_call",
          call_id: "missing-result",
          name: "bash",
          arguments: JSON.stringify({ command: "echo interrupted", description: "Interrupted command" }),
        },
      ],
    });
    writeJson(path.join(session, ".state", "meta.json"), {
      turn: 1,
      input_tokens: 0,
      cached_input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      last_context_tokens: 0,
      cost_usd: 0,
      status: "running",
      transcript_sha: "",
      session_id: "resume-test",
      started_at: new Date().toISOString(),
    });
    const run = await runAgent(session, "openai-responses", server.port);
    expect(run.exitCode).toBe(0);
    expect(JSON.stringify(readTranscript(session).items)).toContain("agent process stopped before it returned");
  } finally {
    server.stop(true);
  }
});

test("tool calls are persisted before execution so a crash can be repaired on resume", async () => {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = await req.json();
      const hasToolResult = JSON.stringify(body.input || []).includes("function_call_output");
      const item = hasToolResult
        ? { type: "message", role: "assistant", content: [{ type: "output_text", text: "crash resume final" }] }
        : {
            type: "function_call",
            call_id: "crash-call",
            name: "bash",
            arguments: JSON.stringify({ command: "kill -9 $PPID", description: "Kill the agent during tool execution" }),
          };
      return new Response(responsesEventStream(item), { headers: { "Content-Type": "text/event-stream" } });
    },
  });
  const session = tempSession();
  try {
    const crashed = await runAgent(session, "openai-responses", server.port);
    expect(crashed.exitCode).not.toBe(0);
    const afterCrash = JSON.stringify(readTranscript(session).items);
    expect(afterCrash).toContain("crash-call");
    expect(afterCrash).not.toContain("agent process stopped before it returned");

    const resumed = await runAgent(session, "openai-responses", server.port);
    expect(resumed.exitCode).toBe(0);
    expect(readResult(session)).toContain("crash resume final");
    const repaired = JSON.stringify(readTranscript(session).items);
    expect(repaired).toContain("agent process stopped before it returned");
  } finally {
    server.stop(true);
  }
});
