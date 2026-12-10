// The anonymous gateway occasionally stalls on Bun's HTTP transport. Use curl
// for this provider only; keep credentials and redirects out of this client.
export async function kiloPost(url: string, payload: string, signal: AbortSignal): Promise<Response> {
  if (signal.aborted) throw new Error("Benchmark request cancelled");
  const child = Bun.spawn(["curl","--silent","--show-error","--no-buffer","--include","--max-time","85",
    "--proto","=https","--header","content-type: application/json","--data-binary","@-","--",url], {
    stdin:new Blob([payload]), stdout:"pipe", stderr:"ignore",
    env:{PATH:"/usr/bin:/bin",HOME:"/nonexistent",LANG:"C.UTF-8"},
  });
  const kill = () => { try { child.kill("SIGKILL"); } catch {} };
  signal.addEventListener("abort",kill,{once:true});
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const removeListener = () => signal.removeEventListener("abort",kill);
  let prefix = "";
  try {
    let boundary = -1;
    while (boundary === -1) {
      const chunk = await reader.read();
      if (chunk.done || prefix.length > 18_000) throw new Error("Missing Kilo response headers");
      prefix += decoder.decode(chunk.value,{stream:true});
      boundary = prefix.indexOf("\r\n\r\n");
    }
    const [statusLine,...lines] = prefix.slice(0,boundary).split("\r\n");
    const status = Number(/^HTTP\/\S+\s+([0-9]{3})/.exec(statusLine)?.[1]);
    if (status < 200 || status > 599 || !Number.isFinite(status)) throw new Error("Invalid Kilo HTTP status");
    const headers = new Headers();
    for (const line of lines) {
      const i = line.indexOf(":");
      if (i > 0) headers.append(line.slice(0,i),line.slice(i+1).trim());
    }
    let buffered = prefix.slice(boundary+4);
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (buffered) {
          controller.enqueue(encoder.encode(buffered)); buffered="";
          return;
        }
        const chunk = await reader.read();
        if (!chunk.done) {
          const decoded = decoder.decode(chunk.value,{stream:true});
          if (decoded) controller.enqueue(encoder.encode(decoded));
          return;
        }
        removeListener();
        if (await child.exited !== 0) {
          controller.error(new Error("Kilo connection interrupted"));
          return;
        }
        const tail = decoder.decode();
        if (tail) controller.enqueue(encoder.encode(tail));
        controller.close();
      },
      async cancel() { kill(); removeListener(); await reader.cancel().catch(()=>{}); },
    });
    return new Response(body,{status,headers});
  } catch (e) {
    kill(); removeListener(); await reader.cancel().catch(()=>{});
    throw e;
  }
}
