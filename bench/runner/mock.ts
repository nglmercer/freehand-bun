import { moduleSource, tasks } from "./suite";
import type { Target } from "./contracts";

export const mockTargets: Target[] = [
  { id: "demo-cedar", label: "Cedar · synthetic", provider: "demo", model: "demo-cedar" },
  { id: "demo-maple", label: "Maple · synthetic", provider: "demo", model: "demo-maple" },
  { id: "demo-spruce", label: "Spruce · synthetic", provider: "demo", model: "demo-spruce" },
];

export function startMock() {
  return Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    if (new URL(req.url).pathname === "/v1/models") {
      return Response.json({ object: "list", data: mockTargets.map(x => ({ id: x.model, object: "model" })) });
    }
    if (req.method !== "POST" || new URL(req.url).pathname !== "/v1/chat/completions") {
      return new Response(null, { status: 404 });
    }
    const data = await req.json() as { model: string; messages: { content?: unknown; role: string }[]; tools?: {function?: {name?: string}}[] };
    const index = mockTargets.findIndex(x => x.model === data.model);
    const message = data.messages.find(x => x.role === "user");
    const id = typeof message?.content === "string" ? /^Task id: ([\w-]+)/m.exec(message.content)?.[1] : null;
    const taskIndex = tasks.findIndex(x => x.id === id);
    if (index < 0 || taskIndex < 0) return Response.json({error:{message:"Unknown mock task/model"}}, {status:400});
    const task = tasks[taskIndex];
    const mockSuccess = (taskIndex + index * 2) % (5 - index) !== 0;
    const lastIsTool = data.messages.some(x => x.role === "tool");
    const bashOnly = data.tools?.length === 1 && data.tools[0].function?.name === "bash";
    const toolName = lastIsTool ? "finish" : bashOnly ? "bash" : "file_editor";
    const next = moduleSource(mockSuccess ? task.solution : "return null;");
    const args = lastIsTool ? {message:"Synthetic run complete."} : bashOnly ? {
      command:"echo '" + Buffer.from(next).toString("base64") + "' | base64 -d > /workspace/task.mjs",
    } : {
      command: "str_replace", path: "/workspace/task.mjs",
      old_str: moduleSource(task.starter), new_str: next,
    };
    const call = { index: 0, id: lastIsTool ? "mock-finish" : "mock-edit", type: "function",
      function: { name: toolName, arguments: JSON.stringify(args) } };
    const usage = { prompt_tokens: 120 + taskIndex * 7, completion_tokens: lastIsTool ? 12 : 50 + taskIndex * 3,
      total_tokens: 120 + taskIndex * 7 + (lastIsTool ? 12 : 50 + taskIndex * 3),
      prompt_tokens_details: { cached_tokens: lastIsTool ? 60 : 0, cache_write_tokens: 0 } };
    const base = { id: lastIsTool ? "mock-two" : "mock-one", created: 1, model: data.model };
    await Bun.sleep(24 + index * 34);
    return new Response([
      { ...base, object:"chat.completion.chunk", choices: [{ index:0, delta:lastIsTool && bashOnly ? {role:"assistant",content:"Synthetic run complete."} : { role:"assistant", tool_calls:[call] }, finish_reason:null }] },
      { ...base, object:"chat.completion.chunk", choices: [{ index:0, delta:{}, finish_reason:lastIsTool && bashOnly ? "stop" : "tool_calls" }] },
      { ...base, object:"chat.completion.chunk", choices: [], usage },
    ].map(x => "data: " + JSON.stringify(x) + "\n\n").join("") + "data: [DONE]\n\n", {
      headers: { "content-type": "text/event-stream", "x-routed-via": "demo/" + data.model },
    });
  }});
}
