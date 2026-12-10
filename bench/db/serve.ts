import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { benchmarkDb, defaultDatabase } from "./store";

const { values } = parseArgs({args:process.argv.slice(2).filter((x,i)=>i!==0||x!=="--"),
  options:{db:{type:"string"},port:{type:"string"},help:{type:"boolean"}}});
if (values.help) {
  console.log("bun run bench:serve -- [--db PATH] [--port N] (serve a previously built dashboard)");
} else {
  const port = Number(values.port ?? 4173);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error("Invalid port");
  const dir = resolve(import.meta.dir,"../dashboard/dist");
  if (!existsSync(dir + "/index.html")) throw new Error("Build the dashboard first: npm run build --prefix bench/dashboard");
  const root = realpathSync(dir);
  const db = benchmarkDb(resolve(values.db ?? defaultDatabase));
  const noStore = {"cache-control":"no-store","x-content-type-options":"nosniff"};
  try {
    const server = Bun.serve({
      hostname:"127.0.0.1",port,
      fetch(req) {
        if (req.method !== "GET" && req.method !== "HEAD") return new Response(null,{status:405});
        const url = new URL(req.url);
        if (url.pathname === "/leaderboard.json") {
          const id = url.searchParams.get("run");
          if (id !== null && !/^[0-9a-f-]{36}$/.test(id)) return new Response(null,{status:400,headers:noStore});
          const found = db.report(id ?? undefined);
          if (!found?.report) return new Response(null,{status:404,headers:noStore});
          if (req.method === "HEAD") return new Response(null,{headers:{...noStore,"content-type":"application/json"}});
          return Response.json({...found.report,runId:found.id},{headers:noStore});
        }
        try {
          const path = realpathSync(resolve(root,"."+decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname)));
          if (!path.startsWith(root+sep) || !statSync(path).isFile()) return new Response(null,{status:404});
          const file = Bun.file(path);
          return new Response(req.method === "HEAD" ? null : file,{headers:{"content-type":file.type,"x-content-type-options":"nosniff"}});
        } catch { return new Response(null,{status:404}); }
      },
    });
    const stop = async () => { await server.stop(true); db.close(); process.exit(0); };
    process.once("SIGINT",stop); process.once("SIGTERM",stop);
    console.log("FreeHand Bench: " + server.url.href);
  } catch (e) { db.close(); throw e; }
}
