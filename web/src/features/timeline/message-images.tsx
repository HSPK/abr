import { For, Show, createEffect, createMemo, createSignal, onCleanup, type JSX } from "solid-js";
import { Icon } from "../../components/icon.tsx";
import type { TimelineItem } from "../../domain/model.ts";
import { RequestFailure } from "../../shared/request.ts";
import { messageImages, splitImageText, type MessageImage } from "../../../../extensions/copilot/message-images.mjs";
import type { Picture, ReadMessageImage } from "./message-image-cache.ts";
import "./message-images.css";
export function ImageMessage(props: { entry: TimelineItem; text: string; renderText?: (text: string) => JSX.Element; read: ReadMessageImage; onAuthError?: () => void; compact?: boolean }) {
  const images = createMemo(() => messageImages(props.entry.event.data), [], {
    equals: (a, b) => a.length === b.length && a.every((image, index) => image.index === b[index]?.index &&
      image.name === b[index]?.name && image.mimeType === b[index]?.mimeType),
  });
  const parts = createMemo(() => {
    const unique = images().filter(image => images().filter(other => other.name === image.name).length === 1);
    const split = splitImageText(props.text, unique.map(image => image.name));
    const placed = new Set(split.flatMap(part => part.type === "image" ? [part.name] : []));
    return [...split.map(part => part.type === "text" ? part : { type: "image" as const, index: unique.find(image => image.name === part.name)!.index }),
      ...images().filter(image => !placed.has(image.name)).map(image => ({ type: "image" as const, index: image.index }))];
  });
  return <div class="message-media-content"><For each={parts()}>{part => part.type === "text"
    ? <Show when={part.text.trim()}><pre class="event-content">{props.renderText ? props.renderText(part.text) : part.text}</pre></Show>
    : <MessagePicture entry={props.entry} image={images().find(image => image.index === part.index)!} read={props.read} onAuthError={props.onAuthError} compact={props.compact} />
  }</For></div>;
}
function MessagePicture(props: { entry: TimelineItem; image: MessageImage; read: ReadMessageImage; onAuthError?: (() => void) | undefined; compact?: boolean }) {
  const [picture, setPicture] = createSignal<Picture>();
  const [error, setError] = createSignal(false);
  const [retry, setRetry] = createSignal(0);
  createEffect(() => {
    if (!error()) return;
    const recover = () => setRetry(value => value + 1);
    window.addEventListener("online", recover, { once: true });
    onCleanup(() => window.removeEventListener("online", recover));
  });
  createEffect(() => {
    retry();
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    setError(false);
    const loaded = (value: Picture) => {
      if (!controller.signal.aborted) setPicture(value);
    };
    const failed = (error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof RequestFailure && error.kind === "auth") props.onAuthError?.();
      setError(true);
    };
    try {
      const value = props.read(props.entry, props.image, controller.signal);
      if (value instanceof Promise) void value.then(loaded, failed);
      else loaded(value);
    } catch (error) { failed(error); }
  });
  return <figure class="message-picture">
    <Show when={picture()} fallback={<div class="message-picture-placeholder" role="status">
      {error() ? "Image unavailable" : "Loading image…"}
      <Show when={error()}><button type="button" class="button text-button" onClick={() => setRetry(value => value + 1)}>{props.compact && <Icon name="refresh" />}Reload</button></Show>
    </div>}>{image => <a href={image().url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${props.image.name}`}>
      <img src={image().url} alt={props.image.name} width={image().width} height={image().height} decoding="async"
        onError={() => { setPicture(undefined); setError(true); }} />
    </a>}</Show>
  </figure>;
}
