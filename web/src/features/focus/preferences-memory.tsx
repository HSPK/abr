import { For, Show, createSignal } from "solid-js";
import { focusMemoryKindSchema, type FocusMemoryItem, type FocusMemoryKind, type FocusPreferences } from "../../../../src/protocol/focus-protocol.ts";
import { closeDialog } from "../../app/state.ts";
import { Icon } from "../../components/icon.tsx";
import { Modal } from "../../components/modal.tsx";
import { SelectControl } from "../../components/select-control.tsx";
import { commandId } from "../../shared/command-id.ts";
import type { FocusData } from "./document.ts";
import { SessionChip } from "./sessions.tsx";

const kindLabel: Record<FocusMemoryKind, string> = {
  intent: "Intent",
  project: "Project",
  preference: "Preference",
  fact: "Fact",
};

const kindOptions = focusMemoryKindSchema.options.map(k => ({ value: k, label: kindLabel[k] }));
const languageOptions = [
  { value: "", label: "Match conversation" },
  { value: "zh-CN", label: "中文" },
  { value: "en", label: "English" },
];

export function FocusSettingsDialog(props: { data: FocusData; openSession(id: string): void }) {
  const [tab, setTab] = createSignal<"preferences" | "memory">("preferences");
  return <Modal id="focus-settings-dialog" title="Focus Settings" class="focus-wide-modal">
    <div class="focus-form modal-form focus-settings-modal">
      <div class="focus-global-tabs" role="tablist" aria-label="Focus settings sections">
        <button type="button" role="tab" aria-selected={tab() === "preferences"} onClick={() => setTab("preferences")}>
          <Icon name="settings" /><span>Preferences</span>
        </button>
        <button type="button" role="tab" aria-selected={tab() === "memory"} onClick={() => setTab("memory")}>
          <Icon name="memory" /><span>Memory</span>
          <Show when={props.data.doc().memory.length > 0}><span class="count">{props.data.doc().memory.length}</span></Show>
        </button>
      </div>
      <Show when={tab() === "preferences"} fallback={
        <FocusMemoryPanel data={props.data} openSession={id => { closeDialog("focus-settings-dialog"); props.openSession(id); }} />
      }>
        <FocusPreferencesPanel data={props.data} />
      </Show>
    </div>
  </Modal>;
}

export function FocusMemoryPanel(props: { data: FocusData; openSession(id: string): void }) {
  const [adding, setAdding] = createSignal(false);
  const [editing, setEditing] = createSignal<string>("");
  const [kind, setKind] = createSignal<FocusMemoryKind>("intent");
  const [title, setTitle] = createSignal("");
  const [detail, setDetail] = createSignal("");

  const items = () => [...props.data.doc().memory].sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));

  function startAdd() {
    setEditing("");
    setKind("intent");
    setTitle("");
    setDetail("");
    setAdding(true);
  }
  function startEdit(item: FocusMemoryItem) {
    setAdding(false);
    setEditing(item.id);
    setKind(item.kind);
    setTitle(item.title);
    setDetail(item.detail);
  }
  async function save(e: Event) {
    e.preventDefault();
    const t = title().trim(), d = detail().trim();
    if (!t || !d) return;
    const id = editing() || commandId();
    const existing = props.data.doc().memory.find(m => m.id === id);
    if (await props.data.commit([{
      type: "upsert_memory",
      item: { id, kind: kind(), title: t, detail: d, pinned: existing?.pinned ?? true },
    }])) {
      setAdding(false);
      setEditing("");
    }
  }

  return <section class="focus-section focus-panel-section">
    <header class="focus-section-header">
      <div class="focus-section-title">
        <h3>Memory <Show when={items().length > 0}><span class="count">{items().length}</span></Show></h3>
        <p class="focus-section-sub">Durable intent, project context, and facts tracked across sessions.</p>
      </div>
      <Show when={!adding() && !editing()}>
        <button type="button" class="button secondary compact" onClick={startAdd}>
          <Icon name="plus" /><span>Add memory</span>
        </button>
      </Show>
    </header>

    <Show when={adding() || editing()}>
      <form class="focus-surface-card focus-memory-form" onSubmit={save}>
        <div class="focus-memory-form-row">
          <div class="focus-meta-select">
            <SelectControl id="focus-memory-kind" label="Memory category" value={kind()} options={kindOptions} sameWidth={false}
              onChange={v => { if (v) setKind(focusMemoryKindSchema.parse(v)); }} />
          </div>
          <input aria-label="Memory title" required maxLength={128} placeholder="Short title…" value={title()}
            onInput={e => setTitle(e.currentTarget.value)} />
        </div>
        <textarea aria-label="Memory detail" rows={3} required maxLength={1024}
          placeholder="What should the coordinator remember across sessions?"
          value={detail()} onInput={e => setDetail(e.currentTarget.value)} />
        <div class="focus-actions">
          <button class="button primary compact" disabled={!title().trim() || !detail().trim()}>
            {editing() ? "Update memory" : "Save memory"}
          </button>
          <button type="button" class="button secondary compact" onClick={() => { setAdding(false); setEditing(""); }}>Cancel</button>
        </div>
      </form>
    </Show>

    <div class="focus-memory-list">
      <For each={items()} fallback={
        <p class="focus-note">No memory entries yet. Sync with the coordinator or add key context manually.</p>
      }>{item =>
        <article class="focus-memory-card" data-pinned={item.pinned}>
          <header class="focus-memory-header">
            <span class="focus-kind-badge" data-kind={item.kind}>{kindLabel[item.kind]}</span>
            <strong>{item.title}</strong>
            <span class="focus-memory-meta">{item.actor === "owner" ? "You" : "Coordinator"}</span>
            <div class="focus-memory-actions">
              <button type="button" class="button icon-button" aria-label={item.pinned ? "Unpin memory" : "Pin memory"}
                title={item.pinned ? "Pinned (protected from coordinator overwrite)" : "Pin memory"}
                data-active={item.pinned}
                onClick={() => void props.data.commit([{
                  type: "upsert_memory",
                  item: { id: item.id, kind: item.kind, title: item.title, detail: item.detail, pinned: !item.pinned },
                }])}>
                <Icon name="pin" />
              </button>
              <button type="button" class="button icon-button" aria-label="Edit memory" title="Edit" onClick={() => startEdit(item)}>
                <Icon name="edit" />
              </button>
              <button type="button" class="button icon-button" aria-label="Delete memory" title="Delete"
                onClick={() => void props.data.commit([{ type: "remove_memory", memoryId: item.id }])}>
                <Icon name="trash" />
              </button>
            </div>
          </header>
          <p class="focus-memory-detail">{item.detail}</p>
          <Show when={item.evidenceSessionId}>{sid =>
            <div class="focus-memory-source">
              <SessionChip sessionId={sid()} open={() => props.openSession(sid())} />
            </div>
          }</Show>
        </article>
      }</For>
    </div>
  </section>;
}

const guidancePresets = [
  "将每个活跃会话归类到对应任务下，相关会话合并到同一任务并标注角色（如 开发者 / 实验观察员 / 评审 / 调研）",
  "所有任务标题、进度、下一步和角色统一使用简洁自然的中文，不写免责声明",
  "跨会话持续跟踪我的核心目标、项目背景和关键约束到 Memory",
];

export function FocusPreferencesPanel(props: { data: FocusData }) {
  const [draft, setDraft] = createSignal<Partial<FocusPreferences>>({});
  const prefs = (): FocusPreferences => ({ ...props.data.doc().preferences, ...draft() });
  const dirty = () => draft().guidance !== undefined && draft().guidance !== props.data.doc().preferences.guidance;

  function patch(next: Partial<FocusPreferences>) {
    setDraft(d => ({ ...d, ...next }));
  }
  async function updateImmediate(next: Partial<FocusPreferences>) {
    await props.data.commit([{ type: "update_preferences", patch: next }]);
  }
  async function saveText(e: Event) {
    e.preventDefault();
    const guidance = draft().guidance;
    if (guidance === undefined || guidance === props.data.doc().preferences.guidance) { setDraft({}); return; }
    if (await props.data.commit([{ type: "update_preferences", patch: { guidance } }])) setDraft({});
  }
  function appendPreset(line: string) {
    const current = prefs().guidance.trim();
    if (current.includes(line)) return;
    patch({ guidance: current ? `${current}\n- ${line}` : `- ${line}` });
  }

  return <section class="focus-section focus-panel-section">
    <header class="focus-section-header">
      <div class="focus-section-title">
        <h3>Preferences</h3>
        <p class="focus-section-sub">Control how the Focus Coordinator updates tasks, links sessions, and tracks memory.</p>
      </div>
    </header>

    <div class="focus-pref-toggles">
      <label class="focus-pref-card">
        <div class="focus-pref-copy">
          <strong>Auto-apply agent updates</strong>
          <span>Apply task updates, session links, and memory directly. Only explicit decisions wait for your choice.</span>
        </div>
        <span class="focus-switch" data-checked={prefs().autoApply}>
          <input type="checkbox" checked={prefs().autoApply} onChange={e => void updateImmediate({ autoApply: e.currentTarget.checked })} />
          <span class="focus-switch-thumb" />
        </span>
      </label>

      <label class="focus-pref-card">
        <div class="focus-pref-copy">
          <strong>Auto-sync on changes</strong>
          <span>Automatically categorize new sessions and incrementally sync conversation progress or task edits. Turn off for manual sync &amp; @agent only.</span>
        </div>
        <span class="focus-switch" data-checked={prefs().autoSync}>
          <input type="checkbox" checked={prefs().autoSync} onChange={e => void updateImmediate({ autoSync: e.currentTarget.checked })} />
          <span class="focus-switch-thumb" />
        </span>
      </label>
    </div>

    <form class="focus-surface-card focus-pref-form" onSubmit={saveText}>
      <div class="focus-form-field">
        <label for="focus-pref-lang">Summary language</label>
        <SelectControl id="focus-pref-lang" label="Summary language" value={prefs().language} options={languageOptions} sameWidth={false}
          onChange={v => void updateImmediate({ language: v ?? "" })} />
      </div>

      <label class="focus-field">
        <span class="focus-field-heading">Focus rules &amp; guidance <small>Read on every sync</small></span>
        <textarea rows={5} maxLength={4096} value={prefs().guidance}
          placeholder="Describe what tasks to track, what noise to ignore, how to group sessions, and your preferred style…"
          onInput={e => patch({ guidance: e.currentTarget.value })} />
      </label>

      <div class="focus-preset-row">
        <For each={guidancePresets}>{preset =>
          <button type="button" class="focus-preset-chip" onClick={() => appendPreset(preset)}>+ {preset}</button>
        }</For>
      </div>

      <Show when={dirty()}>
        <div class="focus-actions">
          <button class="button primary compact">Save preferences</button>
          <button type="button" class="button secondary compact" onClick={() => setDraft({})}>Discard</button>
        </div>
      </Show>
    </form>
  </section>;
}
