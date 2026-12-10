import { run } from "/workspace/task.mjs";

const input = JSON.parse(await Bun.stdin.text());
const result = await run(input);
console.log(JSON.stringify(result));
