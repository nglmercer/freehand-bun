import type { JsonObject } from "./types";

export function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value));
}

export function stripItemIds(item: JsonObject): JsonObject {
  const copy = cloneJson(item);
  if (["message", "reasoning", "function_call"].includes(copy.type)) {
    delete copy.id;
  }
  return copy;
}

export function globMatches(pattern: string, value: string): boolean {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*")
    .replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i").test(value);
}

export function isContextOverflow(status: number, body: string): boolean {
  const lower = body.toLowerCase();
  return (
    status === 413 ||
    lower.includes("context_length_exceeded") ||
    lower.includes("prompt too long") ||
    lower.includes("prompt is too long") ||
    lower.includes("context window") ||
    lower.includes("context length") ||
    lower.includes("maximum context") ||
    /input token count.*exceeds/.test(lower) ||
    lower.includes("exceeded the model's context size")
  );
}

export function backoffSeconds(attempt: number, retryAfter: string | null = null): number {
  let seconds = 0.2 * 2 ** attempt * (0.9 + Math.random() * 0.2);
  if (retryAfter) {
    const numeric = Number(retryAfter);
    if (Number.isFinite(numeric)) {
      seconds = Math.max(seconds, numeric);
    } else {
      const dateMs = Date.parse(retryAfter);
      if (Number.isFinite(dateMs)) {
        seconds = Math.max(seconds, (dateMs - Date.now()) / 1000);
      }
    }
  }
  return Math.min(seconds, 30);
}

export async function sleepSeconds(seconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, seconds * 1000)));
}
