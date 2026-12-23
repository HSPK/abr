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
  const result = await fixture(t, {
    "web/src/components/search-input.tsx": 'export const SearchInput = () => <input type="search" autocomplete="off" />;',
    "web/src/components/usage-meter.tsx": 'export const UsageMeter = () => <div role="meter" class="context-bar" />;',
    "web/src/features/files/browser.tsx": `
      // <input type="search" />
      const hint = 'class="session-indicator"';
      const view = <><SearchInput /><input type="file" /><span class="session-indicator-label" /></>;
      const named = <Button class="button icon-button" aria-labelledby="search-label" />;
      const spread = <button class="icon-button" {...{"aria-label": "Remove"}} />;
      const fields = <form autocomplete="off"><div><input /><textarea /></div></form>;
      const output = <textarea readOnly />;
    `,
    "web/src/features/files/browser.css": `
      /* .button { --row-gap: 2px; } */
      .files .button { margin: var(--row-gap); }
      .files { & .session-indicator { margin: 0; } }
      .select-control-content:is(.project-options, .issue-options) { min-width: 0; }
      .files .select-control-trigger:hover .icon { color: var(--hover); }
      .files .button.primary:not(:disabled):hover { margin: 0; }
    `,
  });
  assert.equal(result.status, 0, result.stderr);
});

test("unnamed icon buttons and editable fields cannot rely on unrelated spreads or empty expressions", async t => {
  const result = await fixture(t, {
    "web/src/app/controls.tsx": `
      const a = <button class="icon-button" {...{disabled: true}} />;
      const b = <Button class="icon-button" aria-label={""} />;
      const c = <Button {...props} class="icon-button" aria-labelledby={active ? "title" : "  "} />;
      const d = <input placeholder="Directory" />;
      const e = <form autocomplete="off"><textarea autocomplete="on" /></form>;
      const f = <input role="searchbox" autocomplete="off" />;
    `,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr.match(/icon-button needs/g)?.length, 3, result.stderr);
  assert.equal(result.stderr.match(/set autocomplete="off"/g)?.length, 2, result.stderr);
  assert.match(result.stderr, /line 7: use SearchInput/);
});

test("feature styles cannot restyle shared interaction states through functional or nested selectors", async t => {
  const result = await fixture(t, {
    "web/src/features/files/controls.css": `
      .button.primary:not(:disabled):hover { color: red; }
      :is(.button.primary, .files):focus-visible { background: blue; }
      .files .select-control-trigger:is(:focus-visible, [data-expanded]) { background: red; }
      .files .select-control-trigger { @media (hover: hover) { &:hover { box-shadow: none; } } }
    `,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.equal(result.stderr.match(/scope .* to a feature/g)?.length, 2, result.stderr);
  assert.equal(result.stderr.match(/use data-select-surface/g)?.length, 2, result.stderr);
});

test("component ownership identifies duplicate controls, including aliased surfaces, with a replacement", async t => {
  const result = await fixture(t, {
    "web/src/components/another-search.tsx": 'const x = <input type={"search"} />;',
    "web/src/features/projects/duplicate.tsx": `
      import { ContextMenu as Menu } from "@kobalte/core/context-menu";
      const content = <Menu.Content />;
      const indicator = <span class={active ? "session-indicator extra" : ""} />;
      const chip = <button classList={{ "active-filter-chip": active }} />;
      const bar = <div role="meter" class="context-bar" />;
      const filters = <div class={\`active-filters \${extra}\`} />;
      const unnamed = <button class="button icon-button" title="Not the accessible label" />;
    `,
    "web/src/app/copy.ts": "navigator.clipboard.writeText(value);",
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /another-search.tsx: line 1: use SearchInput/);
  assert.match(result.stderr, /duplicate.tsx: line 3: use ContextMenuSurface/);
  assert.match(result.stderr, /icon-button needs aria-label or aria-labelledby/);
  for (const name of ["SessionIndicator", "RemovableChip", "ActiveFilterChips", "copyText"])
    assert.ok(result.stderr.includes(`use ${name} from `), result.stderr);
  assert.equal(result.stderr.match(/use UsageMeter/g)?.length, 1);
});

test("component boundaries include lazy imports, shared helpers and unscoped feature CSS", async t => {
  const result = await fixture(t, {
    "web/src/components/late.tsx": 'const load = () => import("../features/sessions/list.tsx");',
    "web/src/components/index.ts": 'export const accidental = true;',
    "web/src/shared/bad.ts": 'type Page = import("../app/state.ts").Page;',
    "web/src/features/files/theme.css": `
      @media (hover: hover) { .files, .button.primary:hover { color: red; } }
      .files { --row-gap: 12px; }
    `,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /late.tsx: shared components must not import feature code/);
  assert.match(result.stderr, /index.ts must only re-export primitives/);
  assert.match(result.stderr, /shared helpers must not import UI code/);
  assert.match(result.stderr, /theme.css: line 2: scope .button.primary:hover/);
  assert.match(result.stderr, /theme.css: line 3: define shared token --row-gap/);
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
