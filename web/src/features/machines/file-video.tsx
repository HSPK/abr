import { Show, createEffect, createSignal, createUniqueId, onCleanup } from "solid-js";
import { Button } from "../../components/index.ts";
import { DeferredSelect } from "../../components/select-control.tsx";
import { FilePaneNote } from "./file-pane-note.tsx";

export function FileMedia(props: { url: string; active: boolean; audio: boolean; download(): void }) {
  let player!: HTMLMediaElement;
  const type = props.audio ? "audio" : "video";
  const speedId = createUniqueId();
  const [rate, setRate] = createSignal("1");
  const [problem, setProblem] = createSignal("");
  const failed = () => setProblem(player.error?.code === 2 ? "Media transfer interrupted." :
    `This ${type} could not be played. Its format or codec may not be supported by this browser.`);
  createEffect(() => { if (!props.active) player.pause(); });
  onCleanup(() => {
    player.pause();
    player.removeAttribute("src");
    player.load();
  });
  return <div class={props.audio ? "file-audio-preview" : "file-video-preview"}>
    {props.audio ? <>
      <audio ref={player} src={props.url} aria-label="Audio preview" controls preload="metadata" onError={failed}
        onRateChange={() => setRate(String(player.playbackRate))} />
      <DeferredSelect id={speedId} label="Playback speed" showLabel value={rate()}
        options={["0.5", "0.75", "1", "1.25", "1.5", "2"].map(value => ({ value, label: `${value}×` }))}
        onChange={value => { if (value) { player.playbackRate = Number(value); setRate(value); } }} />
    </> : <video ref={element => { player = element; }} src={props.url} aria-label="Video preview" controls playsinline preload="metadata" onError={failed} />}
    <Show when={problem()}><FilePaneNote role="alert">{problem()}{" "}
      <Button class="button text-button" onClick={props.download}>Download {type}</Button>
    </FilePaneNote></Show>
  </div>;
}
