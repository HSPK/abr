import { Show, createEffect, createSignal, onCleanup } from "solid-js";
import type { Speaker } from "../../domain/model.ts";
import type { AvatarCache } from "./avatar-cache.ts";

export function MessageAvatar(props: { speaker: Speaker; cache: AvatarCache; safe(value: unknown): string }) {
  const [url, setUrl] = createSignal<string>();
  const [failed, setFailed] = createSignal(false);
  createEffect(() => {
    const source = props.speaker.kind === "user" ? props.speaker.avatar : undefined;
    setUrl(undefined); setFailed(false);
    if (!source) return;
    let active = true;
    onCleanup(() => { active = false; });
    const loaded = (value: string) => { if (active) setUrl(value); };
    const unavailable = () => { if (active) setFailed(true); };
    try {
      const image = props.cache.read(source);
      if (typeof image === "string") loaded(image);
      else void image.then(loaded, unavailable);
    } catch { unavailable(); }
  });
  return <span class={`message-avatar ${props.speaker.kind === "copilot" ? "copilot-avatar" : "user-avatar"}`} aria-hidden="true"
    data-avatar-key={JSON.stringify([props.speaker.kind, props.speaker.name, props.speaker.avatar])}
    title={failed() ? "GitHub avatar unavailable" : undefined}>
    <Show when={props.speaker.kind === "copilot"} fallback={<>
      <span class="avatar-initial">{[...props.safe(props.speaker.name).trim()][0]?.toUpperCase() || "?"}</span>
      <Show when={!failed() && url()} keyed>{image =>
        <img alt="" width="24" height="24" loading="lazy" decoding="async" referrerPolicy="no-referrer" src={image}
          onError={() => { if (url() === image) setFailed(true); }} />
      }</Show>
    </>}><span class="copilot-avatar-icon" /></Show>
  </span>;
}
