import { createSignal, onCleanup, onMount } from "solid-js";
import type { FocusDoc, FocusOperation } from "../../../../src/protocol/focus-protocol.ts";
import { commandId } from "../../shared/command-id.ts";
import type { FocusClient } from "./client.ts";

const emptyDoc: FocusDoc = {
  revision: -1,
  tasks: [],
  links: [],
  proposals: [],
  comments: [],
  preferences: {
    autoApply: true,
    autoSync: true,
    language: "",
    guidance: "",
  },
  memory: [],
  coordinator: {
    enabled: false,
    syncing: false,
    sessionCursors: {},
    pendingHumanChanges: [],
  },
};

const [doc, setDoc] = createSignal<FocusDoc>(emptyDoc);
const [loaded, setLoaded] = createSignal(false);
const [error, setError] = createSignal("");
const [readError, setReadError] = createSignal("");
const [writing, setWriting] = createSignal(false);

let activeClient: FocusClient | undefined;
let lifetime: AbortController | undefined;
let consumers = 0;
let reading = false;
let dirty = false;

export function resetFocusCache() {
  lifetime?.abort();
  lifetime = undefined;
  activeClient = undefined;
  reading = false;
  dirty = false;
  setDoc(emptyDoc);
  setLoaded(false);
  setError("");
  setReadError("");
  setWriting(false);
}

function active() {
  return Boolean(lifetime && !lifetime.signal.aborted);
}

function apply(next: FocusDoc) {
  if (!active()) return;
  if (next.revision >= doc().revision) setDoc(next);
  setLoaded(true);
}

async function refresh() {
  const client = activeClient;
  const controller = lifetime;
  if (!client || !controller || controller.signal.aborted || document.hidden) return;
  if (reading) { dirty = true; return; }
  reading = true;
  try {
    apply(await client("", { signal: controller.signal }));
    if (lifetime === controller && !controller.signal.aborted) setReadError("");
  } catch (e) {
    if (lifetime === controller && !controller.signal.aborted) {
      setReadError(e instanceof Error ? e.message : "Could not load Focus.");
    }
  } finally {
    reading = false;
    if (dirty && lifetime === controller && !controller.signal.aborted) { dirty = false; void refresh(); }
  }
}

async function post(endpoint: "/operations" | "/coordinator" | "/sync", fields: object, revision = doc().revision) {
  const client = activeClient;
  const controller = lifetime;
  if (!client || !controller || controller.signal.aborted || writing() || revision < 0) return false;
  setWriting(true); setError("");
  try {
    apply(await client(endpoint, { method: "POST", body: { ...fields, baseRevision: revision, requestId: commandId() }, signal: controller.signal }));
    return lifetime === controller && !controller.signal.aborted;
  } catch (e) {
    if (lifetime === controller && !controller.signal.aborted) {
      setError(e instanceof Error ? e.message : "Could not save Focus.");
      void refresh();
    }
    return false;
  } finally {
    if (lifetime === controller) setWriting(false);
  }
}

export function focusDocument(client: FocusClient) {
  activeClient = client;
  consumers += 1;
  if (!lifetime || lifetime.signal.aborted) {
    lifetime = new AbortController();
    document.addEventListener("abr:focus-changed", refresh, { signal: lifetime.signal });
    document.addEventListener("visibilitychange", refresh, { signal: lifetime.signal });
  }
  onMount(() => { void refresh(); });
  onCleanup(() => {
    consumers = Math.max(0, consumers - 1);
    if (consumers === 0) {
      lifetime?.abort();
      lifetime = undefined;
      reading = false;
      dirty = false;
    }
  });
  return {
    doc, loaded, error: () => error() || readError(), writing, refresh, post,
    commit: (operations: FocusOperation[], revision?: number) => post("/operations", { operations }, revision),
  };
}
export type FocusData = ReturnType<typeof focusDocument>;
