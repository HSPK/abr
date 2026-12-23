import test from "node:test";
import assert from "node:assert/strict";
import { Command, CommanderError } from "commander";
import { manageService, owningService, serviceStatus } from "../../dist/cli/services.js";
import { registerServiceCommands, type ServiceOptions } from "../../dist/cli/service-cli.js";

test("updates resolve only the persistent user service whose MainPID owns the running process", async () => {
  const show = (name: string, transient = "no") => async (args: string[]) => {
    assert.deepEqual(args.slice(0, 2), ["show", name]);
    return `Id=${name}\nTransient=${transient}\nLoadState=loaded\nActiveState=active\nMainPID=123\n`;
  };
  for (const name of ["abr-daemon.service", "abr-daemon-lizo.service", "bridge@desk.service", "custom-server.service"]) {
    const path = `/user.slice/user-1000.slice/user@1000.service/app.slice/${name}`;
    assert.equal(await owningService(`0::${path}\n`, 123, show(name)), name);
    assert.equal(await owningService(`2:cpu:/unrelated.service\n1:name=systemd:${path}\n`, 123, show(name)), name);
    assert.equal(await owningService(`0::${path}`, 456, show(name)), undefined);
    assert.equal(await owningService(`0::${path}`, 123, show(name, "yes")), undefined);
  }
  for (const path of ["session.scope", "abr-*.service", "--help.service", "abr.service/child"]) {
    assert.equal(await owningService(`0::/user.slice/${path}`, 123, async () => assert.fail()), undefined);
  }
});

test("service lifecycle targets only the named user unit and checks the resulting state", async () => {
  let state = "inactive";
  const calls: string[][] = [];
  const run = async (args: string[]) => {
    calls.push(args);
    if (args[0] !== "show") { state = args[0] === "stop" ? "inactive" : "active"; return ""; }
    return `LoadState=loaded\nActiveState=${state}\nSubState=${state === "active" ? "running" : "dead"}\nMainPID=${state === "active" ? 123 : 0}\nResult=success\nUnitFileState=enabled\nFragmentPath=/private/erga-server.service\n`;
  };
  assert.equal((await manageService("server", "start", run)).pid, 123);
  assert.equal((await manageService("server", "restart", run)).state, "active");
  assert.equal((await manageService("server", "stop", run)).state, "inactive");
  assert.deepEqual(calls.filter(args => args[0] !== "show"), [
    ["start", "erga-server.service"], ["restart", "erga-server.service"], ["stop", "erga-server.service"],
  ]);
  assert.ok(calls.every(args => args[1] === "erga-server.service"));
});

test("service commands still target an existing abr unit after upgrading", async () => {
  const status = await serviceStatus("daemon", async args => args[1] === "abr-daemon.service"
    ? "LoadState=loaded\nActiveState=active\nMainPID=42\n" : "LoadState=not-found\nActiveState=inactive\n");
  assert.equal(status.unit, "abr-daemon.service");
  assert.equal(status.pid, 42);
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
