import { BASH_TOOL_SPEC, NON_RETRYABLE_CODES } from "./constants";
import { runtime } from "./state";
import { StreamFailure, StreamInterrupted, type Digest, type JsonObject, type Provider, type ToolCall } from "./types";
import { cloneJson, stripItemIds } from "./utils";

export function responsesProvider(): Provider {
  return {
    kind: "responses",
    imagePartName: "an input_image part",
    endpoint() {
      return `${runtime.cfg.api_base.replace(/\/$/, "")}/responses`;
    },
    userMessage(text: string): JsonObject {
      return {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text }],
      };
    },
    harnessNote(text: string): JsonObject {
      return {
        type: "message",
        role: "developer",
        content: [{ type: "input_text", text }],
      };
    },
    toolResult(callId: string, output: string): JsonObject {
      return { type: "function_call_output", call_id: callId, output };
    },
    buildBody(inputItems: JsonObject[], promptText: string): JsonObject {
      const body: JsonObject = {
        model: runtime.cfg.model,
        instructions: promptText,
        input: inputItems,
        tools: [BASH_TOOL_SPEC],
        parallel_tool_calls: runtime.cfg.parallel_tool_calls,
        reasoning: { effort: runtime.cfg.reasoning_effort },
        store: false,
        include: ["reasoning.encrypted_content"],
        stream: runtime.cfg.stream,
      };
      if (runtime.cfg.max_output_tokens !== null && runtime.cfg.max_output_tokens !== undefined) {
        body.max_output_tokens = runtime.cfg.max_output_tokens;
      }
      if (runtime.cfg.prompt_cache_key) {
        body.prompt_cache_key = runtime.meta.session_id;
      }
      return body;
    },
    inputItems(input: JsonObject[]): JsonObject[] {
      return input.map(stripItemIds);
    },
    digestStreamEvent(state: JsonObject, eventName: string, data: JsonObject): void {
      const type = data.type || eventName;
      if (type === "response.output_item.done") {
        state.outputItems.set(
          Number(data.output_index ?? data.item?.output_index ?? state.outputItems.size),
          data.item,
        );
      } else if (type === "response.completed" || type === "response.incomplete") {
        state.finalResponse = data.response;
      } else if (type === "response.failed") {
        const failure = data.response || data;
        const code = failure?.error?.code || failure?.code;
        throw new StreamFailure(
          `response failed: ${JSON.stringify(failure)}`,
          !(code && NON_RETRYABLE_CODES.has(code)),
        );
      } else if (type === "error") {
        const code = data?.error?.code || data?.code;
        throw new StreamFailure(
          `stream error: ${JSON.stringify(data)}`,
          !(code && NON_RETRYABLE_CODES.has(code)),
        );
      }
    },
    digestStreamDone(state: JsonObject): Digest {
      if (!state.finalResponse) {
        throw new StreamInterrupted("stream ended without response.completed or response.incomplete");
      }
      const response = cloneJson(state.finalResponse);
      if (!Array.isArray(response.output) || response.output.length === 0) {
        response.output = [...state.outputItems.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, item]) => item);
      }
      return digestResponsesJson(response);
    },
    digestJson(json: JsonObject): Digest {
      return digestResponsesJson(json);
    },
    unpairedToolCalls(input: JsonObject[]): ToolCall[] {
      const answered = new Set(
        input
          .filter((item) => item.type === "function_call_output")
          .map((item) => String(item.call_id)),
      );
      return input
        .filter((item) => item.type === "function_call" && !answered.has(String(item.call_id)))
        .map((item) => ({
          callId: String(item.call_id),
          name: String(item.name || "bash"),
          argumentsText: String(item.arguments || ""),
        }));
    },
    dropReasoning(input: JsonObject[]): { items: JsonObject[]; removed: number } {
      const kept = input.filter((item) => item.type !== "reasoning");
      return { items: kept, removed: input.length - kept.length };
    },
    replaceImages(input: JsonObject[]): { items: JsonObject[]; replaced: number } {
      let replaced = 0;
      const copy = cloneJson(input);
      for (const item of copy) {
        if (!Array.isArray(item.content)) continue;
        item.content = item.content.map((part: JsonObject) => {
          if (part.type === "input_image") {
            replaced += 1;
            return {
              type: "input_text",
              text: "[harness] an attached image was removed because the API rejected image input",
            };
          }
          return part;
        });
      }
      return { items: copy, replaced };
    },
  };
}

export function normalizeChatToolCall(call: JsonObject): ToolCall {
  return {
    callId: String(call.id || call.call_id || ""),
    name: String(call.function?.name || call.name || "bash"),
    argumentsText: String(call.function?.arguments || call.arguments || ""),
  };
}

export function digestResponsesJson(response: JsonObject): Digest {
  const output = Array.isArray(response.output) ? response.output : [];
  const kept: JsonObject[] = [];
  const calls: ToolCall[] = [];
  let replyText = "";
  let refusal = false;

  for (const item of output) {
    if (item.type === "reasoning") {
      if (runtime.cfg.keep_reasoning_items && item.encrypted_content) kept.push(cloneJson(item));
      continue;
    }
    if (item.type === "message" || item.type === "function_call") {
      kept.push(cloneJson(item));
    }
    if (item.type === "function_call") {
      calls.push({
        callId: String(item.call_id || item.id || ""),
        name: String(item.name || "bash"),
        argumentsText: String(item.arguments || ""),
      });
    }
    if (item.type === "message") {
      if (typeof item.content === "string") replyText += item.content;
      if (Array.isArray(item.content)) {
        for (const part of item.content) {
          if (part.type === "output_text" || part.type === "text") replyText += part.text || "";
          if (part.type === "refusal") {
            refusal = true;
            replyText += part.refusal || part.text || "";
          }
        }
      }
      if (item.refusal) {
        refusal = true;
        replyText += String(item.refusal);
      }
    }
  }

  return {
    items: kept,
    calls,
    replyText,
    status: response.status || "completed",
    usage: response.usage || null,
    refusal,
  };
}

export function digestChatPayload(payload: JsonObject): Digest {
  const message = payload.message || payload.choices?.[0]?.message || payload;
  const finishReason = payload.finish_reason || payload.choices?.[0]?.finish_reason || "stop";
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const assistantMessage: JsonObject = {
    role: "assistant",
    content: message.content || "",
  };
  if (toolCalls.length > 0) assistantMessage.tool_calls = toolCalls;
  if (message.refusal) assistantMessage.refusal = message.refusal;

  return {
    items: [assistantMessage],
    calls: toolCalls.map(normalizeChatToolCall),
    replyText: typeof message.content === "string" ? message.content : "",
    status: finishReason === "length" ? "incomplete" : "completed",
    usage: payload.usage || null,
    refusal: Boolean(message.refusal),
  };
}

export function chatProvider(): Provider {
  return {
    kind: "chat",
    imagePartName: "an image_url part",
    endpoint() {
      return `${runtime.cfg.api_base.replace(/\/$/, "")}/chat/completions`;
    },
    userMessage(text: string): JsonObject {
      return { role: "user", content: text };
    },
    harnessNote(text: string): JsonObject {
      return { role: "system", content: text };
    },
    toolResult(callId: string, output: string): JsonObject {
      return { role: "tool", tool_call_id: callId, content: output };
    },
    buildBody(inputItems: JsonObject[], promptText: string, omitStreamOptions: boolean): JsonObject {
      const body: JsonObject = {
        model: runtime.cfg.model,
        messages: [{ role: "system", content: promptText }, ...inputItems],
        tools: [
          {
            type: "function",
            function: {
              name: BASH_TOOL_SPEC.name,
              description: BASH_TOOL_SPEC.description,
              parameters: BASH_TOOL_SPEC.parameters,
            },
          },
        ],
        parallel_tool_calls: runtime.cfg.parallel_tool_calls,
        stream: runtime.cfg.stream,
      };
      if (runtime.cfg.stream && !omitStreamOptions) {
        body.stream_options = { include_usage: true };
      }
      if (runtime.cfg.max_output_tokens !== null && runtime.cfg.max_output_tokens !== undefined) {
        body.max_tokens = runtime.cfg.max_output_tokens;
      }
      return body;
    },
    inputItems(input: JsonObject[]): JsonObject[] {
      return cloneJson(input);
    },
    digestStreamEvent(state: JsonObject, _eventName: string, data: JsonObject): void {
      state.sawAny = true;
      if (data.usage) state.usage = data.usage;
      for (const choice of data.choices || []) {
        if (choice.finish_reason) state.finishReason = choice.finish_reason;
        const delta = choice.delta || {};
        if (typeof delta.content === "string") state.content += delta.content;
        if (delta.refusal) state.refusal = String(delta.refusal);
        for (const toolDelta of delta.tool_calls || []) {
          const index = Number(toolDelta.index || 0);
          if (!state.toolCalls.has(index)) {
            state.toolCalls.set(index, {
              id: toolDelta.id || "",
              type: "function",
              function: { name: "", arguments: "" },
            });
          }
          const current = state.toolCalls.get(index);
          if (toolDelta.id) current.id = toolDelta.id;
          if (toolDelta.function?.name) current.function.name += toolDelta.function.name;
          if (toolDelta.function?.arguments) current.function.arguments += toolDelta.function.arguments;
        }
      }
    },
    digestStreamDone(state: JsonObject): Digest {
      if (!state.sawAny || !state.finishReason) {
        throw new StreamInterrupted("chat stream ended before a finish_reason");
      }
      const toolCalls = [...state.toolCalls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, call]) => call);
      return digestChatPayload({
        message: {
          role: "assistant",
          content: state.content,
          refusal: state.refusal,
          tool_calls: toolCalls,
        },
        finish_reason: state.finishReason,
        usage: state.usage,
      });
    },
    digestJson(json: JsonObject): Digest {
      return digestChatPayload(json);
    },
    unpairedToolCalls(input: JsonObject[]): ToolCall[] {
      const answered = new Set(
        input
          .filter((item) => item.role === "tool")
          .map((item) => String(item.tool_call_id)),
      );
      const missing: ToolCall[] = [];
      for (const item of input) {
        if (item.role !== "assistant" || !Array.isArray(item.tool_calls)) continue;
        for (const call of item.tool_calls) {
          const normalized = normalizeChatToolCall(call);
          if (!answered.has(normalized.callId)) missing.push(normalized);
        }
      }
      return missing;
    },
    dropReasoning(input: JsonObject[]): { items: JsonObject[]; removed: number } {
      return { items: input, removed: 0 };
    },
    replaceImages(input: JsonObject[]): { items: JsonObject[]; replaced: number } {
      let replaced = 0;
      const copy = cloneJson(input);
      for (const item of copy) {
        if (!Array.isArray(item.content)) continue;
        item.content = item.content.map((part: JsonObject) => {
          if (part.type === "image_url") {
            replaced += 1;
            return {
              type: "text",
              text: "[harness] an attached image was removed because the API rejected image input",
            };
          }
          return part;
        });
      }
      return { items: copy, replaced };
    },
  };
}

export function makeProvider(): Provider {
  if (runtime.cfg.provider === "openai-responses") return responsesProvider();
  if (["openai-chat", "kilo-free"].includes(runtime.cfg.provider)) return chatProvider();
  throw new Error(`unsupported provider: ${runtime.cfg.provider}`);
}
