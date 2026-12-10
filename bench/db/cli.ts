import { parseArgs } from "node:util";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { benchmarkDb, defaultDatabase } from "./store";

const { values, positionals } = parseArgs({ allowPositionals:true, args:process.argv.slice(2).filter((x,i)=>i!==0||x!=="--"),
  options:{db:{type:"string"},run:{type:"string"},out:{type:"string"},help:{type:"boolean"}} });
const cmd = positionals[0];
if (values.help || !cmd) {
  console.log("bun run bench:db -- list [--db PATH]\nbun run bench:db -- export [--db PATH] [--run ID] [--out FILE]");
} else {
  const db = benchmarkDb(values.db === ":memory:" ? ":memory:" : resolve(values.db ?? defaultDatabase));
  try {
    if (positionals.length !== 1 || !["list","export"].includes(cmd)) throw new Error("Use list or export");
    if (cmd === "list") console.log(JSON.stringify(db.history(),null,2));
    else {
      const found = db.report(values.run);
      if (!found?.report) throw new Error("No completed live run with verified results was found");
      const report = {...found.report, runId:found.id};
      const contents = JSON.stringify(report,null,2) + "\n";
      if (!values.out) process.stdout.write(contents);
      else {
        const file = resolve(values.out);
        mkdirSync(dirname(file),{recursive:true});
        const pending = file + "." + randomUUID() + ".tmp";
        writeFileSync(pending,contents,{flag:"wx",mode:0o600});
        renameSync(pending,file);
        console.log("Wrote " + file);
      }
    }
  } catch (error) {
    console.error(error instanceof Error?error.message:String(error));
    process.exitCode=1;
  } finally {
    db.close();
  }
}
