import { For, Show, createEffect, createMemo, createSignal, onCleanup, onMount, type JSX } from "solid-js";
import { Icon } from "../../components/index.ts";
import type { TimelineItem, UserMessageItem } from "../../domain/model.ts";
import { RequestFailure } from "../../shared/request.ts";
import { messageImages, splitImageText, type MessageImage } from "../../../../extensions/copilot/message-images.mjs";
import type { Picture, ReadMessageImage } from "./message-image-cache.ts";
import "./message-images.css";

export function MarkerImages(props: { entry: UserMessageItem; read: ReadMessageImage }) {
  let strip!: HTMLSpanElement;
  const [visible, setVisible] = createSignal(false);
  onMount(() => {
    const observer = new IntersectionObserver(entries => setVisible(entries.at(-1)!.isIntersecting));
    observer.observe(strip);
    onCleanup(() => observer.disconnect());
  });
  const indices = () => props.entry.imageIndices ?? [];
  return <span class="marker-images" ref={strip} aria-hidden="true">
    <For each={indices().slice(0, 3)}>{(index, position) => {
      const [url, setUrl] = createSignal<string>();
      createEffect(() => {
        setUrl(undefined);
        if (!visible()) return;
        const controller = new AbortController();
        onCleanup(() => controller.abort());
        const entry = props.entry;
        const load = async () => {
          const picture = await props.read({ event: entry, sequence: entry.sequence }, { index }, controller.signal);
          if (!controller.signal.aborted) setUrl(picture.url);
        };
        void load().catch(() => { /* Keep the image icon when history bytes are unavailable. */ });
      });
      return <span class="marker-image">
        <Show when={url()} fallback={<Icon name="image" />}>{src =>
          <img src={src()} alt="" decoding="async" draggable={false} onError={() => setUrl(undefined)} />
        }</Show>
        <Show when={position() === 2 && indices().length > 3}><span>+{indices().length - 3}</span></Show>
      </span>;
    }}</For>
  </span>;
}

export function ImageMessage(props: { entry: TimelineItem; text: string; renderText?: (text: string) => JSX.Element; read: ReadMessageImage; onAuthError?: () => void }) {
  const images = createMemo(() => messageImages(props.entry.event.data), [], {
    equals: (a, b) => a.length === b.length && a.every((image, index) => image.index === b[index]?.index &&
      image.name === b[index]?.name && image.mimeType === b[index]?.mimeType),
  });
  const parts = createMemo(() => {
    const names = new Map<string, MessageImage | undefined>();
    for (const image of images()) names.set(image.name, names.has(image.name) ? undefined : image);
    const unique = [...names].flatMap(([name, image]) => image ? [name] : []);
    const split = splitImageText(props.text, unique);
    const placed = new Set(split.flatMap(part => part.type === "image" ? [part.name] : []));
    return [...split.map(part => part.type === "text" ? part : { type: "image" as const, image: names.get(part.name)! }),
      ...images().filter(image => !placed.has(image.name)).map(image => ({ type: "image" as const, image }))];
  });
  return <div class="message-media-content"><For each={parts()}>{part => part.type === "text"
    ? <Show when={part.text.trim()}><pre class="event-content">{props.renderText ? props.renderText(part.text) : part.text}</pre></Show>
    : <MessagePicture entry={props.entry} image={part.image} read={props.read} onAuthError={props.onAuthError} />
  }</For></div>;
}
function MessagePicture(props: { entry: TimelineItem; image: MessageImage; read: ReadMessageImage; onAuthError?: (() => void) | undefined }) {
  const [picture, setPicture] = createSignal<Picture>();
  const [error, setError] = createSignal("");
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
    setError("");
    const loaded = (value: Picture) => {
      if (!controller.signal.aborted) setPicture(value);
    };
    const failed = (error: unknown) => {
      if (controller.signal.aborted) return;
      if (error instanceof RequestFailure && error.kind === "auth") props.onAuthError?.();
      setError(error instanceof RequestFailure && error.code === "history_unavailable" && error.sourceMessage?.startsWith("Claude image unavailable:")
        ? error.sourceMessage : "Image unavailable");
    };
    try {
      const value = props.read(props.entry, props.image, controller.signal);
      if (value instanceof Promise) void value.then(loaded, failed);
      else loaded(value);
    } catch (error) { failed(error); }
  });
  return <figure class="message-picture">
    <Show when={picture()} fallback={<div class="message-picture-placeholder" role="status">
      {error() || "Loading image…"}
      <Show when={error()}><button type="button" class="button text-button" onClick={() => setRetry(value => value + 1)}>Reload</button></Show>
    </div>}>{image => <a href={image().url} target="_blank" rel="noopener noreferrer" aria-label={`Open ${props.image.name}`}>
      <img src={image().url} alt={props.image.name} width={image().width} height={image().height} decoding="async"
        onError={() => { setPicture(undefined); setError("Image unavailable"); }} />
    </a>}</Show>
  </figure>;
}
