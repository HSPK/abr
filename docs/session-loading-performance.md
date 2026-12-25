# Measuring per-session message loading

Use the native reader and the browser as separate benchmarks. `benchmark-events.mjs` measures the legacy SQLite store; it is **not** the production transcript read path.

```sh
npm run build
node scripts/benchmark-events.mjs
node scripts/benchmark-navigation.mjs
node scripts/benchmark-session-loading.mjs
node scripts/benchmark-session-browser.mjs
```

The session benchmarks print JSON lines. `ERGA_BENCH_SAMPLES` defaults to 5; increase it for better tail-latency estimates. Run sequentially, not alongside builds or tests. Install Playwright's matching Chromium if missing. The benchmarks create and remove dedicated fixture homes, honor `TMPDIR`, and do not read real conversations, launch a model, restart services, or connect to a real extension.

`ERGA_NAV_RECORDS` sets the navigation workload size and `ERGA_BENCHMARK_DIR` selects the event benchmark output directory. The corresponding `ABR_` variables remain fallbacks.

### Diagnosing an upward scroll in the browser

Open a loaded conversation in the main view. In its browser console, run `ergaScrollDiagnostics.start()`, scroll up through several pages, then run `ergaScrollDiagnostics.stop()`. Optionally use the browser's network throttling to reproduce a slow read. The recorder is off by default. It runs locally for at most 60 seconds, keeps the latest 32 reads, and stops on a view or session change or an explicit message jump. `stop()` still returns the last recording after an automatic stop. It sends nothing and reports no message text, URLs, session IDs or credentials.

| What the report shows | How to interpret it |
| --- | --- |
| `prefetchChecks`, `closestPrefetchMiss` | If no request started, compare the distance to the old edge with the prefetch threshold at the closest rejected check. Zero checks means no eligible older-page distance check was observed, not a slow server. |
| `requestedAtMs`, `readyAtMs`, `readMs` | Times use one clock relative to recording start. Read time includes the client request, transport, native read and JSON decoding; it is not server-only latency. A previously cached page has no invented network duration. |
| `edgeReachedAtMs`, `startDistancePx`, `edgeWaitMs` | Compare first observed edge arrival against request start. A request starting at the edge had no head start. Wait sums frame-sampled intervals within 2 px of the old edge, not the whole request duration. `edgeWaitP95Ms` uses only displayed pages; always check the count. |
| `applyAtMs`, `displayedAtMs`, `applyToDisplayMs` | A ready page can deliberately wait in the prefetch cache. `applyAtMs` starts the merge; display is the first sampled animation frame with older rows in the virtual list, **not** a compositor timestamp. `usedCache` links reuse to the original read when observed. Incomplete pages retain their last phase. |
| `maxIdleShiftPx`, `anchorKind`, `anchorLost` | Position of the same visible text range (or message block fallback), relative to the viewport, sampled across the prepend and two more frames. Over 2 px while stationary is worth investigating. `null` means no comparable sample, not zero motion. A removed anchor is flagged separately; active gestures are not counted as layout drift. |

For a repeatable comparison, run `npm run test:browser -- test/browser/history-smoothness.spec.mjs -g 'scroll diagnostics'`. The consecutive-page fixture injects 240/320/400 ms delays and writes `scroll-diagnostics.json` under its `test-results/` directory. A separate positive control injects a 12 px shift to check that the recorder can detect one. These are fixture measurements, not estimates of production latency.

### Opt-in replay of a representative local session

`ERGA_BENCH_SAMPLES=7 node scripts/benchmark-session-replay.mjs /path/to/events.jsonl` explicitly opts into reading that journal. Select an inactive file you own. The harness checks that it did not change during copying, uses a private temporary copy and fresh loopback-only registrations, blocks off-origin browser requests and avatars, and prints aggregate timings rather than messages or session identifiers. No prompt, command or append is sent. The temporary home is removed on normal exit; use a private `TMPDIR` when measuring sensitive journals.

For the selection and scroll optimization, two real journals were selected by size (median and upper quartile of 33 recently updated sessions). Seven application-cold runs per journal per build used the same headless Chromium mobile viewport (390×844) with a warm OS file cache. Each run waited for visible conversation content and a settled window, revealed older rows, then scrolled 6,480 px in both directions combined. No production service or model was used for the replay.

| Median measurement, before → after | 13.44 MiB journal | 179.10 MiB journal |
|---|---:|---:|
| Selection to first visible content | 141.0 → 129.3 ms | 132.8 → 124.0 ms |
| Selection to bootstrap request start | 30.1 → 4.2 ms | 31.0 → 4.4 ms |
| Bootstrap request duration | 47.4 → 65.2 ms | 50.6 → 69.4 ms |
| First earlier-page request duration | 78.6 → 21.6 ms | 87.8 → 68.0 ms |
| Settled top edge to older window | 115.6 → 117.2 ms | 140.5 → 143.9 ms |
| Browser layouts during prepend and scroll | 83 → 75 | 113 → 109 |
| Scroll frame interval, p95 within each run | 16.7 → 16.8 ms | 16.7 → 16.7 ms |

Starting the selected read before repainting the inventory moved first paint earlier despite longer bootstrap request times. Exact-source reuse of already projected root rows helped the first prepend. Unchanged virtual ranges no longer reconcile on every scroll frame; fewer layouts did **not** translate into a measurable frame-rate gain, nor did the later settled-window advance improve. These timings are not physical-phone measurements.

## What is measured

- **Workloads:** 64, 2,400 and 8,000 native records; 4,800 records with 90% child scope per 80-record cycle; and 800 long/tool-heavy records with 24,000-character assistant turns and 32 KiB tool outputs. The last three journals exceed 8 MiB. Content, record IDs, timestamps and page requests are deterministic; session IDs/epochs and ephemeral loopback ports are fresh.
- **Reader:** each sample uses a fresh source and reader. Measure an 80-row filtered bootstrap, repeated bootstrap, history tail/before/after, user messages, complete overview, ordinal window, searched window and one committed live append. Warm bootstrap uses the same reader and options. Application cold does not mean flushed OS page cache.
- **Counters:** wall time and process CPU are milliseconds. FileHandle read count, bytes and elapsed read time are application I/O, not physical storage throughput. Elapsed reads may overlap for indexed navigation. JSON parse and native mapper time are synchronous elapsed time. Copy count/bytes instrument explicit `Buffer.from(Buffer)` and `Buffer.concat` calls, not every V8 allocation. Reply bytes measure uncompressed JSON. For sampled call stacks, add `node --cpu-prof --cpu-prof-dir=<existing-directory>` before the script name.
- **Browser:** one headless Chromium page at a time; freshly registered synthetic sessions use the real loopback server, daemon, history RPC and browser notification sockets. Timings start at session selection, scroll, index interaction or journal append and end after a paint opportunity for the target DOM. Cold loads require the final Markdown heading to intersect the message viewport. Resource Timing separates bootstrap latency/encoded body bytes, completion of `Response.json()`, and the remaining validation/projection/Markdown/virtual-render/frame time. Restored sessions may paint before their validation request completes. Watch-to-paint includes the daemon's unsynchronized filesystem polling interval. The searched jump includes the normal input debounce.
- **Statistics:** nearest-rank p50/p95 and arithmetic mean. With five samples p95 is the slowest sample; differences of a few milliseconds, single-run control timings and watch poll phase are not reliable throughput changes. Use the same Node, Chromium, host and fixture order on both builds.

## Changes measured

1. Reuse sanitized native events. Apply category, cursor and subagent filters before building compact summaries or search text. User-index reads validate identities without materializing tool projections. Ranged root pages retain child identity and ancestry for explicit detail reads without copying child message bodies into a page.
2. Parse bounded, complete lines in the read buffer. Split records still use the same validated decoder, with streaming beyond its original threshold. Hash full snapshots in chunks and individual records only where required. Check the last byte first for a committed newline. Read short indexed records into exact-sized buffers, overlapping at most four small position reads without crossing the scan byte budget.
3. Reuse bounded, defensively cloned bootstrap pages for ranged sources too. Non-ranged bootstrap can retain a body-free, weight-limited mapper checkpoint and distinct event/user frontiers. After an append, hash the previously committed prefix before decoding the suffix; detect middle rewrites, preserve mapper context and fall back when either cursor or filter is incompatible. No on-disk index or projection.

The wire protocol, transport validation, frontend cache policies, Markdown implementation and rendering behavior are unchanged.

## Reference run

Linux, Node 22.23.4, Playwright 1.63.0, single browser worker, five independent samples per profile. Measured the working tree **before edits**; it already contained the lazy subagent implementation at `0e53ca0`. For the expanded copy counters, searched windows and browser scenarios, also built that exact source separately and ran the identical final harness on both versions. No private session files were used.

### Real loopback browser pipeline

Time from selection or append to painted target, milliseconds. The first three numeric columns are **before → after**; reduction is calculated on the unrounded mean.

| Scenario | p50 | p95 | Mean | Reduction | Mean bootstrap/sync network |
|---|---:|---:|---:|---:|---:|
| Cold small | 69.9 → 55.2 | 95.6 → 57.9 | 77.1 → 55.2 | 28% | 46.7 → 23.3 |
| Cold medium | 155.0 → 146.7 | 269.0 → 227.2 | 178.2 → 158.5 | 11% | 116.5 → 92.6 |
| Cold ranged | 147.7 → 101.6 | 195.3 → 122.1 | 156.4 → 102.4 | 35% | 124.8 → 70.8 |
| Cold child-heavy | 175.3 → 110.6 | 232.1 → 133.6 | 183.6 → 110.8 | 40% | 146.4 → 74.5 |
| Cold long/tool-heavy | 62.4 → 62.1 | 76.4 → 78.8 | 65.2 → 65.6 | −0.7% | 34.3 → 34.0 |
| Medium restored | 41.8 → 37.8 | 46.6 → 41.4 | 42.2 → 37.0 | 12% | No bootstrap |
| Medium live, including watcher | 404.5 → 254.6 | 554.5 → 554.9 | 412.3 → 307.6 | 25% | 81.4 → 8.7 |

Ranged reading actions, mean ms: **earlier page** 137.0 → 115.5; **open index** 25.1 → 24.5; **lookup** 428.2 → 334.7; **jump to rendered target** 112.6 → 92.4.

No navigation requests competed with the measured cold bootstraps before response end. Mean browser JSON completion was under 1 ms after response end; post-JSON work including frames was roughly 22–41 ms. Compressed cold bootstraps were only 1.1–2.1 KiB. No evidence justified changing compression, weakening transport validation or altering Markdown, scroll anchoring or virtualization. The long-turn cold paint was effectively unchanged; a faster server does not necessarily save a frame. Watch-to-paint p95 barely moved despite faster sync because notification polling still dominates.

### Native reads

Mean milliseconds, **before → after**. Bytes shown in headings are journal sizes. `find` includes completing the search, not just returning a partial total.

| Operation | Small (16,904 B) | Medium (802,803 B) | Ranged (13,944,903 B) | Child-heavy (10,905,785 B) | Long (9,062,522 B) |
|---|---:|---:|---:|---:|---:|
| Cold bootstrap | 11.1 → 9.9 | 81.0 → 62.0 | 68.2 → 49.0 | 54.6 → 31.5 | 24.5 → 22.9 |
| Warm bootstrap | 1.5 → 1.4 | 1.6 → 1.6 | 59.4 → 1.6 | 49.1 → 1.3 | 23.5 → 1.5 |
| Live append | 5.5 → 2.1 | 63.7 → 3.3 | 3.3 → 1.7 | 1.9 → 1.7 | 2.6 → 1.7 |
| History tail | 5.8 → 5.5 | 71.8 → 54.2 | 58.8 → 42.8 | 47.0 → 27.6 | 23.1 → 20.9 |
| History before | 5.8 → 4.7 | 66.8 → 42.2 | 60.4 → 44.6 | 50.1 → 29.5 | 24.3 → 20.8 |
| History after | 5.9 → 4.9 | 64.2 → 32.3 | 53.1 → 29.6 | 47.2 → 27.7 | 23.1 → 19.1 |
| User-message tail | 5.0 → 2.1 | 64.2 → 13.9 | 56.3 → 31.2 | 58.2 → 35.5 | 22.7 → 17.4 |
| Overview | 5.3 → 3.7 | 64.9 → 31.2 | 224.4 → 87.5 | 151.0 → 61.5 | 65.9 → 36.9 |
| Ordinal window | 5.8 → 3.2 | 63.7 → 30.6 | 7.8 → 3.4 | 1.2 → 1.0 | 7.8 → 3.1 |
| Find | 5.3 → 3.3 | 62.5 → 30.7 | 118.2 → 32.3 | 6.7 → 2.8 | 11.4 → 4.5 |

Cold path diagnostics (means except the percentile columns):

| Profile | Wall p50 ms | Wall p95 ms | CPU ms | Read bytes | Reads | Copy allocations | Copied bytes |
|---|---:|---:|---:|---:|---:|---:|---:|
| Small | 6.6 → 5.2 | 31.0 → 28.0 | 17.9 → 15.5 | 42,000 → 25,097 | 4 → 4 | 128 → 0 | 33,680 → 0 |
| Medium | 74.8 → 54.0 | 109.4 → 96.1 | 102.9 → 79.9 | 876,531 → 810,996 | 16 → 16 | 4,812 → 36 | 1,600,806 → 10,480 |
| Ranged | 62.0 → 45.1 | 88.6 → 62.6 | 79.2 → 55.6 | 4,782,939 → 4,717,404 | 75 → 75 | 2,730 → 102 | 4,697,134 → 418,376 |
| Children | 50.9 → 29.6 | 69.2 → 36.5 | 67.1 → 38.5 | 4,778,560 → 4,713,025 | 75 → 75 | 2,102 → 102 | 4,689,004 → 538,854 |
| Long | 24.5 → 22.6 | 25.4 → 26.7 | 27.4 → 30.0 | 4,771,563 → 4,706,028 | 75 → 75 | 450 → 102 | 4,676,662 → 2,034,580 |

Ranged warm reopens went from about **4.19 MB to zero journal payload bytes**. Medium live sync parsed **one rather than 2,401 records**, but still read the old prefix to validate its digest. All 50 native scenarios returned the same serialized response sizes before and after. On cold medium, read/JSON parse/map time was 2.9/5.6/27.5 → 2.1/4.6/25.3 ms. CPU profiles over the whole suite put about 8.22 → 4.03 s of samples under `scan`, 3.04 → 1.75 s under the mapper, and 0.66 → 0.21 s under compact projection (inclusive, not additive).

Iteration evidence: the first projection-only pass cut the 24,000-record navigation control from 743 to 445 ms; bounded decoding and cache reuse reduced the ranged warm mean from about 61 to 1.6 ms. Small in-flight navigation batches subsequently cut ranged filtered lookup from 75.6 to 32.3 ms without reading intervening tool bodies. A 128 KiB checkpoint ceiling missed the medium tool-heavy workload; the final 512 KiB ceiling retains it, with at most eight such entries.

### Existing controls

`benchmark-navigation.mjs` indexed the same 53,548,823-byte journal and 300 users in **743 → 312 ms (58% less)**, 4 → 2 requests, 54,009,777 → 53,944,242 bytes read. Last page: **2 → 2 ms**, 0 → 0 bytes read. Maximum buffered record stayed 2,257 bytes.

`benchmark-events.mjs` (100,000 SQLite events, 10 warmups, 80 samples, ms):

| Legacy operation | p50 before → after | p95 before → after |
|---|---:|---:|
| Compact tail | 1.26 → 1.19 | 2.84 → 2.49 |
| Full tail | 1.76 → 1.73 | 4.25 → 4.20 |
| Compact after | 1.16 → 1.19 | 1.39 → 1.35 |
| User-index tail | 1.71 → 1.75 | 2.02 → 2.03 |
| Literal / Chinese / short search | 0.80 / 1.03 / 2.53 → 0.80 / 1.00 / 2.50 | 0.85 / 1.16 / 2.67 → 0.84 / 1.16 / 2.58 |
| Tool detail | 0.17 → 0.17 | 0.28 → 0.21 |
| Live sync | 4.91 → 5.05 | 7.36 → 7.97 |

Seed throughput: 3,261 → 3,258 events/s. Compact/full response sizes: unchanged at 118,338 / 328,866 bytes. There is no claimed SQLite performance gain.

### Validation

`npm run check`, `npm run check:structure`, `npm run build`, `npm run build:test`, and `git diff --check` passed. Strict streaming, source-change, recovery and range suites, including the new regressions:

```sh
node --test dist/test/native-{history-source,history-streaming,ranges,idle-sync}.test.js dist/test/history-services.test.js
# 79 passed, 0 failed

taskset -c 0-3 npm test
# 973 passed, 11 failed, 2 skipped

npm run test:browser -- --workers=1 --output=.erga-bench/pw \
  test/browser/{native-history,ranged-history,subagents,session-cache,read-recovery,message-navigation,message-arrival}.spec.mjs
# 75 passed, 5 failed; subagent focus passed on stable-assets rerun
```

Full-suite failures were investigated separately instead of changing unrelated application behavior:

- The same 5 `timeline-ranges` and 2 `message-recovery` unit failures reproduced on `0e53ca0` (including the missing `toolsQuery` test stub). All 3 Herdr launcher integration failures also reproduced there. The server disk-stall test passed in isolation on both builds.
- Four `message-arrival` animation-count failures reproduced on `0e53ca0` with unchanged frontend assets and a separate single-worker fixture. The remaining subagent-focus failure coincided with another build replacing `dist/web/index.html`; its isolated rerun passed. The browser test fixture uses its own in-memory history adapter, not the optimized native reader; the paint benchmark above uses the real reader.
- For the broad Node run, project-local `TMPDIR` had a temporary CommonJS package boundary: generated extensionless fixture executables use `require`, whereas the repository is ESM. These homes, A/B builds, raw profiles, screenshots and benchmark outputs were removed after verification.
