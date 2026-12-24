import { batch, createEffect, createMemo, createSignal, on, onCleanup } from "solid-js";
import { createStore, reconcile } from "solid-js/store";
import { inboxPage, type InboxChange, type InboxPage, type InboxQuery } from "../../../../src/protocol/inbox.ts";
import { setView, view } from "../../app/state.ts";
import { RequestFailure, failureMessage, type Request } from "../../shared/request.ts";

function empty(hasUnread = false): InboxPage {
  return { items: [], hasUnread, newer: false, older: false };
}
type Cursor = Pick<InboxQuery, "before" | "after">;

export function createInbox(request: Request, disconnect: (message: string) => void) {
  const [data, setData] = createStore(empty());
  const [visible, setVisible] = createSignal(!document.hidden);
  const [revision, setRevision] = createSignal(0);
  const [cursor, setCursor] = createSignal<Cursor>({});
  const [loading, setLoading] = createSignal(false);
  const [saving, setSaving] = createSignal<number>();
  const [failed, setFailed] = createSignal(false);
  const [retry, setRetry] = createSignal<InboxChange>();
  const refresh = () => setRevision(value => value + 1);
  const visibility = () => setVisible(!document.hidden);
  document.addEventListener("visibilitychange", visibility);
  onCleanup(() => document.removeEventListener("visibilitychange", visibility));
  const selected = createMemo(() => data.items.find(row => row.sequence === view.inboxItem) ??
    (data.selected?.sequence === view.inboxItem ? data.selected : undefined));
  let epoch = 0;
  let offset = 0;
  let opened: number | null = null;

  function failure(error: unknown) {
    if (error instanceof RequestFailure && error.kind === "auth") disconnect(failureMessage(error));
    else setFailed(true);
  }
  async function change(input: InboxChange) {
    if (saving() !== undefined) return;
    const version = epoch;
    setSaving(input.sequence);
    setRetry(undefined);
    try {
      await request("/api/inbox", { method: "PUT", body: input });
      if (version !== epoch) return;
      batch(() => {
        if (view.inboxItem === input.sequence && (input.action === "archive" || input.action === "restore")) {
          setView("inboxItem", null);
        }
        refresh();
      });
    } catch (error) {
      if (version !== epoch) return;
      setRetry(input);
      failure(error);
    } finally { if (version === epoch) setSaving(undefined); }
  }

  function navigate(next: Cursor) {
    offset = 0;
    batch(() => {
      setView("inboxItem", null);
      setCursor(next);
      setData(reconcile(empty(data.hasUnread)));
    });
  }
  createEffect(on(() => view.inboxArchived, () => {
    offset = 0;
    setCursor({});
    setData(reconcile(empty(data.hasUnread)));
  }, { defer: true }));
  createEffect(() => {
    if (!view.signedIn) {
      epoch++;
      offset = 0;
      opened = null;
      setSaving(undefined);
      setRetry(undefined);
      setFailed(false);
      setCursor({});
      setData(reconcile(empty()));
      return;
    }
    if (!visible()) return;
    revision();
    const active = view.page === "inbox";
    const query = new URLSearchParams({ folder: active ? view.inboxArchived ? "archive" : "inbox" : "badge" });
    if (active) {
      const { before, after } = cursor();
      if (before) query.set("before", String(before));
      if (after) query.set("after", String(after));
      if (view.inboxItem) query.set("selected", String(view.inboxItem));
    }
    const controller = new AbortController();
    const { signal } = controller;
    onCleanup(() => controller.abort());
    setLoading(active);
    void request(`/api/inbox?${query}`, { signal }).then(value => {
      if (signal.aborted) return;
      const page = inboxPage.parse(value);
      if (!active) { setData("hasUnread", page.hasUnread); return; }
      batch(() => {
        setData(reconcile(page, { key: "sequence" }));
        if (!retry()) setFailed(false);
        if (page.selected && page.selected.archived !== view.inboxArchived) setView("inboxItem", null);
      });
    }).catch(error => { if (!signal.aborted) failure(error); })
      .finally(() => { if (!signal.aborted) setLoading(false); });
  });
  createEffect(() => {
    if (view.page !== "inbox" || !view.inboxItem) { opened = null; return; }
    const item = selected();
    if (!item || !visible() || saving() !== undefined || opened === item.sequence) return;
    opened = item.sequence;
    if (item.unread) void change({ sequence: item.sequence, action: "read" });
  });
  return {
    data, selected, loading, failed, saving, change, navigate, refresh, hasUnread: () => data.hasUnread,
    restoreScroll(list: HTMLElement) {
      list.scrollTop = offset;
      onCleanup(() => { if (view.signedIn) offset = list.scrollTop; });
    },
    retry() {
      const input = retry();
      if (input) void change(input);
      else refresh();
    },
  };
}
