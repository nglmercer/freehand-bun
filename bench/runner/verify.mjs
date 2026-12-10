// Emitted before any submission code runs. A missing marker identifies a
// broken verifier launch, not a failed assertion in the submitted program.
console.log("FREEHAND_VERIFIER_READY");
if (process.argv[2] === "cli") {
  await import("/workspace/cli.mjs");
} else {
  const { run } = await import("/workspace/task.mjs");
  const input = JSON.parse(await Bun.stdin.text());
  const result = await run(input);
  console.log(JSON.stringify(result));
}
