import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const checker = fileURLToPath(new URL("../../scripts/check-structure.mjs", import.meta.url));

async function fixture(t, files) {
  const root = await mkdtemp(join(tmpdir(), "abr-architecture-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sources = {
    "src/cli.ts": "",
    "src/sessions/launch.ts": "export const launch = () => {};",
    "web/src/components/icon.tsx": "export const icon = true;",
    "web/src/components/index.ts": 'export { icon } from "./icon.tsx";',
    "web/src/features/sessions/list.tsx": 'import { icon } from "../../components/index.ts";',
    ...files,
  };
  for (const [path, content] of Object.entries(sources)) {
    const target = join(root, path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
  }
  const result = spawnSync(process.execPath, [checker], { cwd: root, encoding: "utf8", timeout: 10000 });
  if (result.error) throw result.error;
  assert.equal(result.signal, null);
  return result;
}

test("architecture permits grouped implementations and features consuming shared controls", async t => {
  const result = await fixture(t);
  assert.equal(result.status, 0, result.stderr);
});

test("architecture rejects misplaced implementations and shared controls importing or re-exporting features", async t => {
  const result = await fixture(t, {
    "src/launch.ts": "export const launch = () => {};",
    "src/test/launch.test.ts": "",
    "web/src/components/direct.tsx": 'import "../features/sessions/list.tsx";',
    "web/src/components/index.ts": 'export * from "../features/sessions/list.tsx";',
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /src[/\\]launch\.ts: place implementations/);
  assert.match(result.stderr, /src\/test: keep tests under test/);
  assert.match(result.stderr, /components[/\\]direct\.tsx: shared components must not import feature code/);
  assert.match(result.stderr, /components[/\\]index\.ts: shared components must not import feature code/);
});
