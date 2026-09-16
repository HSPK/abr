import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { record } from "./report.mjs";

const state = JSON.parse(await readFile(new URL("../.abr-progress.json", import.meta.url), "utf8"));
const deadline = Date.parse(state.end);
if (!Number.isFinite(deadline)) throw new Error("The report observation deadline is invalid");
const run = (args) => new Promise((resolve) => {
  const child = spawn("npm", args, { cwd: new URL("../", import.meta.url), stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  const collect = (chunk) => { output = (output + chunk.toString()).slice(-12000); };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const timeout = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }, 90000);
  child.on("error", (error) => resolve({ code: -1, output: error.message }));
  child.on("close", (code) => { clearTimeout(timeout); resolve({ code, output }); });
});

await record("monitor", "in_progress", "Thirty-minute observation started; compilation and existing tests are sampled every two minutes.");
while (Date.now() < deadline) {
  const checked = await run(["run", "check"]);
  await record("typecheck", checked.code === 0 ? "passed" : "failed", checked.output);
  if (checked.code === 0) {
    const tested = await run(["test"]);
    await record("automated-tests", tested.code === 0 ? "passed" : "failed", tested.output);
  }
  await record("monitor", "in_progress", "Progress sampled. Any reported failure reflects the working tree at this timestamp.");
  await sleep(Math.min(120000, Math.max(0, deadline - Date.now())));
}
await record("monitor", "done", "Thirty-minute observation window completed. Component-specific entries record delivered functionality and remaining limitations.");
