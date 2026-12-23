import { createSignal, onCleanup } from "solid-js";
import { copyText } from "./clipboard.ts";

export function createCopyFeedback() {
  const [state, setState] = createSignal<"idle" | "copied" | "failed">("idle");
  let timer: ReturnType<typeof setTimeout> | undefined;
  let latest = 0;
  let disposed = false;
  onCleanup(() => {
    disposed = true;
    clearTimeout(timer);
  });

  async function copy(text: string) {
    if (disposed) return;
    const request = ++latest;
    let result: "copied" | "failed";
    try {
      await copyText(text);
      result = "copied";
    } catch {
      result = "failed";
    }
    if (disposed || request !== latest) return;
    clearTimeout(timer);
    timer = setTimeout(() => setState("idle"), 1500);
    setState(result);
  }

  return { copy, state };
}
