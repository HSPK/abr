import { For, Show, createEffect, createSignal, onCleanup, onMount } from "solid-js";
import { Button, Icon } from "../../components/index.ts";
import { HeaderTrail } from "../../components/header-trail.tsx";
import { textHint } from "../../shared/text-hint.ts";
import { pinPreview, pinSource, sessionPins, type MessagePin, type MessagePosition } from "./message-pins.ts";
import "./pinned-messages.css";

interface PinProps { sessionId: string; unpin(pin: MessagePin): void }

function PinnedMessage(props: PinProps & { pin: MessagePosition }) {
  let chip!: HTMLDivElement;
  const [visible, setVisible] = createSignal(false);
  const [preview, setPreview] = createSignal<{ epoch: string | null; text?: string }>();
  const source = () => {
    const current = pinSource();
    return current?.id === props.sessionId ? current : undefined;
  };
  const currentPreview = () => preview()?.epoch === source()?.epoch ? preview() : undefined;
  const unavailable = () => !!currentPreview() && !currentPreview()?.text;
  const label = () => unavailable() ? "Message unavailable" : currentPreview()?.text || `Message ${props.pin.sequence}`;
  onMount(() => {
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting));
    observer.observe(chip);
    onCleanup(() => observer.disconnect());
  });
  createEffect(() => {
    const active = source();
    if (!active || !visible() || currentPreview()) return;
    const controller = new AbortController();
    onCleanup(() => controller.abort());
    void pinPreview(active, props.pin, controller.signal).then(text => {
      if (!controller.signal.aborted) setPreview({ epoch: active.epoch, text });
    }).catch(() => { /* The position remains usable even if its preview could not load. */ });
  });
  function remove() {
    const neighbor = chip.nextElementSibling ?? chip.previousElementSibling;
    props.unpin({ ...props.pin, sessionId: props.sessionId });
    (neighbor?.querySelector("button") ?? document.getElementById("events"))?.focus({ preventScroll: true });
  }
  return <div class="message-pin chip-with-action" ref={chip}>
    <Button class="button chip chip-hit-area" aria-label={`Jump to pinned message: ${label()}`} disabled={!source() || unavailable()} onClick={() => {
      source()?.timeline.navigation.choose(props.pin.sequence, props.pin.eventId);
    }}>
      <Icon name="pin" /><span ref={textHint}>{label()}</span>
    </Button>
    <Button class="button icon-button" aria-label={`Unpin message: ${label()}`} onClick={remove}>
      <Icon name="close" />
    </Button>
  </div>;
}

export function PinnedMessages(props: PinProps) {
  const pins = () => sessionPins(props.sessionId);
  let trail!: HTMLDivElement;
  createEffect((previous: number) => {
    const count = pins()?.length ?? 0;
    if (count > previous && trail) trail.scrollLeft = 0;
    return count;
  }, 0);
  return <Show when={pins()?.length}>
    <HeaderTrail class="message-pins" label="Pinned messages" ref={element => { trail = element; }}>
      <For each={pins()}>{pin => <PinnedMessage {...props} pin={pin} />}</For>
    </HeaderTrail>
  </Show>;
}
