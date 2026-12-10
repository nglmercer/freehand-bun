import { expect, test } from "bun:test";
import { parseSse } from "../src/client";
import { chatProvider } from "../src/providers";
import { runtime } from "../src/state";
import { StreamFailure, StreamInterrupted } from "../src/types";

test("chat stream returns at DONE despite a server keeping the connection open", async () => {
  runtime.provider = chatProvider();
  let cancelled = false, resets = 0;
  const res = new Response(new ReadableStream({
    start(ctrl) {
      ctrl.enqueue(new TextEncoder().encode(': keepalive\n\ndata: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'));
    },
    cancel() { cancelled = true; },
  }));
  expect(await parseSse(res,()=>{resets++})).toMatchObject({replyText:"ok"});
  expect(cancelled).toBe(true);
  expect(resets).toBe(1);
});

test("chat streams reject embedded errors and incomplete responses ending in DONE", async () => {
  runtime.provider = chatProvider();
  await expect(parseSse(new Response('data: {"error":{"code":"quota_exceeded"}}\n\n'),()=>{})).rejects.toBeInstanceOf(StreamFailure);
  await expect(parseSse(new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: [DONE]\n\n'),()=>{})).rejects.toBeInstanceOf(StreamInterrupted);
});
