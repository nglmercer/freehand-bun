export type JsonObject = Record<string, any>;

export type ToolCall = {
  callId: string;
  name: string;
  argumentsText: string;
};

export type Digest = {
  items: JsonObject[];
  calls: ToolCall[];
  replyText: string;
  status: string;
  usage: JsonObject | null;
  refusal: boolean;
  incompleteDetails?: JsonObject | null;
  responseId?: string | null;
  reasoningContent?: string | null;
};

export type ToolExecutionResult = {
  text: string;
  observation?: JsonObject;
  isError?: boolean;
  finishMessage?: string;
};

export type Provider = {
  kind: "responses" | "chat";
  imagePartName: string;
  endpoint(): string;
  userMessage(text: string): JsonObject;
  harnessNote(text: string): JsonObject;
  toolResult(callId: string, output: string): JsonObject;
  buildBody(items: JsonObject[], promptText: string, omitChatStreamOptions: boolean): JsonObject;
  inputItems(items: JsonObject[]): JsonObject[];
  digestStreamEvent(state: JsonObject, eventName: string, data: JsonObject): void;
  digestStreamDone(state: JsonObject): Digest;
  digestJson(json: JsonObject): Digest;
  unpairedToolCalls(items: JsonObject[]): ToolCall[];
  repairToolPairs(items: JsonObject[], text: string): number;
  dropReasoning(items: JsonObject[]): { items: JsonObject[]; removed: number };
  replaceImages(items: JsonObject[]): { items: JsonObject[]; replaced: number };
};

export class HttpError extends Error {
  status: number;
  body: string;
  retryAfter: string | null;

  constructor(status: number, body: string, retryAfter: string | null = null) {
    super(`HTTP ${status}: ${body.slice(0, 500)}`);
    this.status = status;
    this.body = body;
    this.retryAfter = retryAfter;
  }
}

export class NetworkError extends Error {}
export class StreamFailure extends Error {
  retryable: boolean;

  constructor(message: string, retryable = true) {
    super(message);
    this.retryable = retryable;
  }
}
export class StreamInterrupted extends Error {}
export class ContextFullError extends Error {}
