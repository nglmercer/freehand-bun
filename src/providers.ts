import { NON_RETRYABLE_CODES } from "./constants";
import { responsesToolSchemas, chatToolSchemas } from "./toolspec";
import { runtime } from "./state";
import { StreamFailure, StreamInterrupted, type Digest, type JsonObject, type Provider, type ToolCall } from "./types";
import { cloneJson, stripItemIds } from "./utils";

const IMAGE_REMOVED = "[harness] an attached image was removed because the API rejected image input";


function failureFromEmbeddedError(json: JsonObject): StreamFailure | null {
  if (!json.error) return null;
  const err = json.error && typeof json.error === "object" ? json.error : { message: String(json.error) };
  const code = err.code || err.type;
  return new StreamFailure(JSON.stringify({ error: err }), !(code && NON_RETRYABLE_CODES.has(code)));
}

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
      if (!runtime.condensationInProgress) body.tools = responsesToolSchemas();
      return body;
    },
    inputItems(input: JsonObject[]): JsonObject[] {
      return input
        .filter((item) => !(item.type === "reasoning" && !item.encrypted_content))
        .map(stripItemIds);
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
      if (state.outputItems.size > 0) {
        response.output = [...state.outputItems.entries()]
          .sort(([a], [b]) => a - b)
          .map(([, item]) => item);
      }
      return digestResponsesJson(response);
    },
    digestJson(json: JsonObject): Digest {
      const embedded = failureFromEmbeddedError(json);
      if (embedded) throw embedded;
      if (!["completed", "incomplete"].includes(String(json.status || "")) || !Array.isArray(json.output)) {
        throw new StreamInterrupted("the API returned an unfinished response");
      }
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
          name: String(item.name || "terminal"),
          argumentsText: String(item.arguments || ""),
        }));
    },
    repairToolPairs(input: JsonObject[], text: string): number {
      const answered = new Set(
        input
          .filter((item) => item.type === "function_call_output")
          .map((item) => String(item.call_id)),
      );
      const out: JsonObject[] = [];
      let pending: string[] = [];
      let added = 0;
      for (const item of [...input, {}]) {
        if (pending.length > 0 && !["function_call", "function_call_output"].includes(item.type)) {
          for (const callId of pending) {
            out.push({ type: "function_call_output", call_id: callId, output: text });
          }
          added += pending.length;
          pending = [];
        }
        if (Object.keys(item).length > 0) out.push(item);
        if (item.type === "function_call_output") {
          pending = pending.filter((callId) => callId !== String(item.call_id));
        }
        if (item.type === "function_call" && !answered.has(String(item.call_id))) {
          pending.push(String(item.call_id));
        }
      }
      input.splice(0, input.length, ...out);
      return added;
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
            return { type: "input_text", text: IMAGE_REMOVED };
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
    name: String(call.function?.name || call.name || "terminal"),
    argumentsText: String(call.function?.arguments || call.arguments || ""),
  };
}

export function digestResponsesJson(response: JsonObject): Digest {
  const output = Array.isArray(response.output) ? response.output : [];
  const kept: JsonObject[] = [];
  const calls: ToolCall[] = [];
  let replyText = "";
  let refusal = Boolean(response.refusal);

  for (const item of output) {
    if (item.type === "reasoning") {
      if (runtime.cfg.keep_reasoning_items && item.encrypted_content) {
        kept.push(
          Object.fromEntries(
            ["type", "id", "summary", "encrypted_content", "content"].filter((key) => key in item).map((key) => [key, cloneJson(item[key])]),
          ),
        );
      }
      continue;
    }
    if (item.type === "message" || item.type === "function_call") {
      kept.push(cloneJson(item));
    } else {
      kept.push(cloneJson(item));
    }
    if (item.type === "function_call") {
      calls.push({
        callId: String(item.call_id || item.id || ""),
        name: String(item.name || "terminal"),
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
    incompleteDetails: response.incomplete_details || null,
    responseId: response.id || null,
  };
}


function normalizeChatUsage(usage: JsonObject | null | undefined): JsonObject | null {
  if (!usage || typeof usage !== "object") return null;
  const promptDetails = usage.prompt_tokens_details || {};
  const completionDetails = usage.completion_tokens_details || {};
  const out: JsonObject = {
    input_tokens: Number(usage.prompt_tokens || 0),
    input_tokens_details: {
      cached_tokens: Number(promptDetails.cached_tokens || usage.prompt_cache_hit_tokens || 0),
      cache_write_tokens: Number(promptDetails.cache_write_tokens || 0),
    },
    output_tokens: Number(usage.completion_tokens || 0),
    output_tokens_details: {
      reasoning_tokens: Number(completionDetails.reasoning_tokens || 0),
    },
  };
  if (typeof usage.cost === "number") out.cost_usd = usage.cost;
  return out;
}

export function digestChatPayload(payload: JsonObject): Digest {
  const choice = payload.choices?.[0] || {};
  const message = payload.message || choice.message || payload;
  const finishReason = payload.finish_reason || choice.finish_reason || "stop";
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  const assistantMessage: JsonObject = {
    role: "assistant",
    content: message.content ?? "",
  };
  if (toolCalls.length > 0) assistantMessage.tool_calls = cloneJson(toolCalls);
  const reasoningContent = message.reasoning_content ?? message.reasoning;
  if (typeof reasoningContent === "string" && reasoningContent) {
    assistantMessage.reasoning_content = reasoningContent;
  }
  if (Array.isArray(message.reasoning_details)) {
    assistantMessage.reasoning_details = cloneJson(message.reasoning_details);
  }
  if (message.refusal) assistantMessage.refusal = message.refusal;

  return {
    items: [assistantMessage],
    calls: toolCalls.map(normalizeChatToolCall),
    replyText: typeof message.content === "string" ? message.content : "",
    status: finishReason === "length" ? "incomplete" : "completed",
    usage: normalizeChatUsage(payload.usage),
    refusal: Boolean(message.refusal) || finishReason === "content_filter",
    incompleteDetails: finishReason === "length" ? { reason: "length" } : null,
    responseId: payload.id || null,
    reasoningContent: typeof reasoningContent === "string" ? reasoningContent : null,
  };
}

function mergeStreamList(acc: JsonObject[], incoming: any): void {
  if (!Array.isArray(incoming)) return;
  for (const item of incoming) {
    if (!item || typeof item !== "object") continue;
    const index = item.index;
    if (
      typeof index === "number" &&
      index >= 0 &&
      index < acc.length &&
      acc[index].type === item.type
    ) {
      const current = acc[index];
      for (const [key, value] of Object.entries(item)) {
        if (["text", "summary", "data", "signature"].includes(key) && typeof value === "string") {
          current[key] = String(current[key] || "") + value;
        } else if (value !== null && value !== undefined) {
          current[key] = value;
        }
      }
    } else {
      acc.push(cloneJson(item));
    }
  }
}

function chatShouldSendReasoning(input: JsonObject[]): boolean {
  const setting = runtime.cfg.send_reasoning;
  if (setting === true || setting === "on" || setting === "true" || setting === "always") return true;
  if (setting === false || setting === "off" || setting === "false" || setting === "never") return false;
  return input.some((item) => Array.isArray(item.reasoning_details));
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
      return { role: "user", content: text };
    },
    toolResult(callId: string, output: string): JsonObject {
      return { role: "tool", tool_call_id: callId, content: output };
    },
    buildBody(inputItems: JsonObject[], promptText: string, omitStreamOptions: boolean): JsonObject {
      const body: JsonObject = {
        model: runtime.cfg.model,
        messages: [{ role: "system", content: promptText }, ...inputItems],
        parallel_tool_calls: runtime.cfg.parallel_tool_calls,
        stream: runtime.cfg.stream,
      };
      if (runtime.cfg.stream && !omitStreamOptions) {
        body.stream_options = { include_usage: true };
      }
      if (runtime.cfg.max_output_tokens !== null && runtime.cfg.max_output_tokens !== undefined) {
        body.max_tokens = runtime.cfg.max_output_tokens;
      }
      if (!runtime.condensationInProgress) body.tools = chatToolSchemas();
      return body;
    },
    inputItems(input: JsonObject[]): JsonObject[] {
      const sendReasoning = chatShouldSendReasoning(input);
      const copy = cloneJson(input) as JsonObject[];
      const out: JsonObject[] = [];
      for (const original of copy) {
        const item = { ...original };
        if (!sendReasoning) {
          delete item.reasoning_content;
          delete item.reasoning;
          delete item.reasoning_details;
        }
        if (item.role === "assistant") {
          const hasReasoning = Boolean(item.reasoning_content || item.reasoning || item.reasoning_details);
          if (!item.content && !item.tool_calls && !(sendReasoning && hasReasoning)) continue;
          if (item.content === null || item.content === undefined) item.content = "";
        }
        if (item.role === "tool" && Array.isArray(item.content)) {
          item.content = item.content
            .map((part: JsonObject) => (typeof part === "string" ? part : part.text || ""))
            .join("");
        }
        out.push(item);
      }
      return out;
    },
    digestStreamEvent(state: JsonObject, _eventName: string, data: JsonObject): void {
      const embedded = failureFromEmbeddedError(data);
      if (embedded) throw embedded;
      state.sawAny = true;
      if (data.usage) state.usage = data.usage;
      for (const choice of data.choices || []) {
        if (choice.finish_reason) state.finishReason = choice.finish_reason;
        const delta = choice.delta || {};
        if (typeof delta.content === "string") state.content += delta.content;
        const reasoning = delta.reasoning_content ?? delta.reasoning;
        if (typeof reasoning === "string") state.reasoning += reasoning;
        if (delta.reasoning_details) mergeStreamList(state.reasoningDetails, delta.reasoning_details);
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
        throw new StreamInterrupted("chat stream ended before its final chunk");
      }
      const toolCalls = [...state.toolCalls.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, call], index) => ({ ...call, id: call.id || `call_${index}` }));
      return digestChatPayload({
        message: {
          role: "assistant",
          content: state.content || (toolCalls.length > 0 ? "" : null),
          refusal: state.refusal,
          tool_calls: toolCalls,
          reasoning_content: state.reasoning,
          reasoning_details: state.reasoningDetails,
        },
        finish_reason: state.finishReason || "stop",
        usage: state.usage,
      });
    },
    digestJson(json: JsonObject): Digest {
      const embedded = failureFromEmbeddedError(json);
      if (embedded) throw embedded;
      const choice = json.choices?.[0];
      if (!choice || typeof choice.message !== "object" || choice.finish_reason === null || choice.finish_reason === undefined) {
        throw new StreamInterrupted("the API returned an unfinished chat response");
      }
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
    repairToolPairs(input: JsonObject[], text: string): number {
      const missing = new Set(this.unpairedToolCalls(input).map((call) => call.callId));
      let added = 0;
      let index = 0;
      while (index < input.length) {
        const item = input[index];
        const ids = item.role === "assistant" && Array.isArray(item.tool_calls)
          ? item.tool_calls.map((call: JsonObject) => String(call.id || call.call_id || ""))
          : [];
        const inserts = ids
          .filter((id) => missing.has(id))
          .map((id) => ({ role: "tool", tool_call_id: id, content: text }));
        input.splice(index + 1, 0, ...inserts);
        added += inserts.length;
        index += 1 + inserts.length;
      }
      return added;
    },
    dropReasoning(input: JsonObject[]): { items: JsonObject[]; removed: number } {
      let removed = 0;
      const copy = cloneJson(input) as JsonObject[];
      for (const item of copy) {
        for (const key of ["reasoning_content", "reasoning", "reasoning_details"]) {
          if (key in item) {
            delete item[key];
            removed += 1;
          }
        }
      }
      return { items: copy, removed };
    },
    replaceImages(input: JsonObject[]): { items: JsonObject[]; replaced: number } {
      let replaced = 0;
      const copy = cloneJson(input);
      for (const item of copy) {
        if (!Array.isArray(item.content)) continue;
        item.content = item.content.map((part: JsonObject) => {
          if (["image_url", "input_image", "image"].includes(part.type)) {
            replaced += 1;
            return { type: "text", text: IMAGE_REMOVED };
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
