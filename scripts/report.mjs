import { readFile, writeFile, rename, mkdir, rmdir } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const statePath = new URL(".erga-progress.json", root);
export async function readProgress() {
  try {
    return JSON.parse(await readFile(statePath, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return JSON.parse(await readFile(new URL(".abr-progress.json", root), "utf8"));
  }
}
const reportPath = new URL("report.html", root);
const escape = (text) => String(text).replace(/[&<>"']/g, (char) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]);

export async function record(component, status, detail) {
  const lock = new URL(".erga-report-lock/", root);
  const deadline = Date.now() + 15000;
  for (;;) {
    try { await mkdir(lock); break; }
    catch (error) {
      if (error.code !== "EEXIST" || Date.now() > deadline) throw error;
      await sleep(50);
    }
  }
  try {
  let state;
  try {
    state = await readProgress();
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const start = process.env.ERGA_REPORT_START ?? process.env.ABR_REPORT_START ?? new Date().toISOString();
    const end = process.env.ERGA_REPORT_END ?? process.env.ABR_REPORT_END ?? new Date(Date.parse(start) + 30 * 60000).toISOString();
    state = { start, end, entries: [], components: {} };
  }
  const at = new Date().toISOString();
  state.components[component] = { status, detail, at };
  state.entries.push({ component, status, detail, at });
  state.updatedAt = at;
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`);
  await render(state);
  } finally {
    await rmdir(lock);
  }
}

export async function render(state) {
  const elapsed = Math.max(0, (Date.now() - Date.parse(state.start)) / 60000);
  const rows = Object.entries(state.components).map(([name, item]) =>
    `<tr><td>${escape(name)}</td><td class="${escape(item.status)}">${escape(item.status)}</td><td>${escape(item.detail)}</td><td>${escape(item.at)}</td></tr>`).join("");
  const history = [...state.entries].reverse().map((item) =>
    `<li><time>${escape(item.at)}</time> <strong>${escape(item.component)}: ${escape(item.status)}</strong><pre>${escape(item.detail)}</pre></li>`).join("");
  const html = `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="30"><title>erga implementation report</title>
<style>body{font:16px system-ui;background:#0d1117;color:#e6edf3;max-width:1200px;margin:40px auto;padding:0 24px}h1{color:#79c0ff}table{width:100%;border-collapse:collapse}td,th{padding:12px;text-align:left;border-bottom:1px solid #30363d;vertical-align:top}pre{white-space:pre-wrap;overflow-wrap:anywhere;color:#a6b3c3}.done,.passed{color:#3fb950}.failed,.blocked{color:#f85149}.in_progress{color:#d29922}time{color:#8b949e}li{margin:22px 0}progress{width:100%}</style>
<h1>erga</h1>
<p>Implementation and observation window: <strong>${escape(state.start)} — ${escape(state.end)}</strong></p>
<p>Last recorded update: ${escape(state.updatedAt)}. Elapsed: ${elapsed.toFixed(1)} minutes. Updates describe observed results, not estimated completion.</p>
<progress value="${Math.min(30, elapsed)}" max="30"></progress>
<h2>Components</h2><table><thead><tr><th>Component</th><th>Status</th><th>Observed result</th><th>Updated (UTC)</th></tr></thead><tbody>${rows}</tbody></table>
<h2>Timeline</h2><ol>${history}</ol></html>`;
  const temp = new URL("report.html.tmp", root);
  await writeFile(temp, html);
  await rename(temp, reportPath);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [component, status, ...detail] = process.argv.slice(2);
  if (!component || !status || detail.length === 0) {
    throw new Error("Usage: npm run report -- <component> <status> <detail>");
  }
  await record(component, status, detail.join(" "));
}
