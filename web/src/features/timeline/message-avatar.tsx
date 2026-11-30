import { Show, createEffect, createMemo, createSignal } from "solid-js";
import { cleanText, type Speaker } from "../../domain/model.ts";
import { avatars } from "./avatar-cache.ts";
import { ModelBrandIcon } from "./model-brand.tsx";

export function MessageAvatar(props: { speaker: Speaker }) {
  const avatar = createMemo(() => {
    const source = props.speaker.kind === "user" ? props.speaker.avatar : undefined;
    if (!source) return;
    try { return avatars.read(source); }
    catch { return { url: undefined, failed: true }; }
  });
  const [failed, setFailed] = createSignal(false);
  createEffect(() => { avatar()?.url; setFailed(false); });
  return <span class={`message-avatar ${props.speaker.kind === "copilot" ? "copilot-avatar" : "user-avatar"}`} aria-hidden="true"
    data-avatar-key={JSON.stringify([props.speaker.kind, props.speaker.name, props.speaker.avatar, props.speaker.provider])}
    title={failed() || avatar()?.failed ? avatar()?.url ? "GitHub avatar refresh unavailable" : "GitHub avatar unavailable" : undefined}>
    <Show when={props.speaker.kind === "copilot"} fallback={<>
      <span class="avatar-initial">{[...cleanText(props.speaker.name).trim()][0]?.toUpperCase() || "?"}</span>
      <Show when={!failed() && avatar()?.url} keyed>{image =>
        <img alt="" width="20" height="20" loading="eager" decoding="sync" referrerPolicy="no-referrer" src={image}
          onError={() => { if (avatar()?.url === image) setFailed(true); }} />
      }</Show>
    </>}><ModelBrandIcon provider={props.speaker.provider ?? "copilot"} /></Show>
  </span>;
}
