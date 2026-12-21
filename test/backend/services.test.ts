import test from "node:test";
import assert from "node:assert/strict";
import { Command, CommanderError } from "commander";
import { manageService, serviceStatus } from "../../dist/cli/services.js";
import { registerServiceCommands, type ServiceOptions } from "../../dist/cli/service-cli.js";

test("service lifecycle targets only the named user unit and checks the resulting state", async () => {
  let state = "inactive";
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    if (args[0] !== "show") { state = args[0] === "stop" ? "inactive" : "active"; return ""; }
    return `LoadState=loaded\nActiveState=${state}\nSubState=${state === "active" ? "running" : "dead"}\nMainPID=${state === "active" ? 123 : 0}\nResult=success\nUnitFileState=enabled\nFragmentPath=/private/abr-server.service\n`;
  };
  assert.equal((await manageService("server", "start", run)).pid, 123);
  assert.equal((await manageService("server", "restart", run)).state, "active");
  assert.equal((await manageService("server", "stop", run)).state, "inactive");
  assert.deepEqual(calls.filter(args => args[0] !== "show"), [
    ["start", "abr-server.service"], ["restart", "abr-server.service"], ["stop", "abr-server.service"],
  ]);
  assert.ok(calls.every(args => args[1] === "abr-server.service"));
});

test("missing units, failed starts and invalid status responses are explicit", async () => {
  const absent = async () => "LoadState=not-found\nActiveState=inactive\nSubState=dead\nMainPID=0\n";
  assert.equal((await serviceStatus("daemon", absent)).installed, false);
  await assert.rejects(manageService("daemon", "start", absent), /not installed.*foreground/);
  await assert.rejects(serviceStatus("server", async () => "unexpected output"), /Invalid/);
  const failed = async () => "LoadState=loaded\nActiveState=failed\nSubState=failed\nMainPID=0\nResult=exit-code\n";
  await assert.rejects(manageService("daemon", "start", failed), /failed\/failed/);
});

test("service groups require explicit run and reject legacy runtime flags", async () => {
  const invocations: ServiceOptions[] = [];
  const program = () => {
    const root = new Command().exitOverride().configureOutput({ writeErr: () => {}, writeOut: () => {} });
    registerServiceCommands(root, "server", async options => { invocations.push(options); });
    registerServiceCommands(root, "daemon", async options => { invocations.push(options); });
    return root;
  };
  await program().parseAsync(["server", "run", "--host", "0.0.0.0", "--port", "7789", "--allow-remote"], { from: "user" });
  await program().parseAsync(["daemon", "run", "--offline"], { from: "user" });
  assert.deepEqual(invocations, [{ host: "0.0.0.0", port: 7789, allowRemote: true }, { offline: true }]);
  for (const name of ["server", "daemon"]) {
    await assert.rejects(program().parseAsync([name], { from: "user" }),
      error => error instanceof CommanderError && error.exitCode === 1);
  }
  assert.equal(invocations.length, 2);
  await program().parseAsync(["daemon", "run", "--copilot-home", "."], { from: "user" });
  assert.deepEqual(invocations.at(-1), { copilotHome: process.cwd() });
  await assert.rejects(program().parseAsync(["daemon", "run", "--copilot-home", " "], { from: "user" }), /must not be empty/);
  await assert.rejects(program().parseAsync(["server", "run", "--copilot-home", "."], { from: "user" }), /unknown option/);
  await assert.rejects(program().parseAsync(["server", "--host", "127.0.0.1"], { from: "user" }), /unknown option/);
  await assert.rejects(program().parseAsync(["daemon", "--offline"], { from: "user" }), /unknown option/);
  await assert.rejects(program().parseAsync(["server", "start", "--host", "127.0.0.1"], { from: "user" }), /unknown option/);
  await assert.rejects(program().parseAsync(["server", "run", "--port", "0"], { from: "user" }), /Port/);
});
