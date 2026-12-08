import { Show, createSignal, onCleanup } from "solid-js";
import { Button } from "../../components/index.ts";

export function FileVideo(props: { url: string; download(): void }) {
  let player!: HTMLVideoElement;
  const [problem, setProblem] = createSignal("");
  onCleanup(() => {
    player.pause();
    player.removeAttribute("src");
    player.load();
  });
  return <div class="file-video-preview">
    <video ref={player} src={props.url} aria-label="Video preview" controls playsinline preload="metadata"
      onError={() => setProblem(player.error?.code === 2 ? "Video transfer interrupted." : "This video could not be played. Its format or codec may not be supported by this browser.")} />
    <Show when={problem()}><div class="file-pane-note" role="alert">{problem()}{" "}
      <Button class="button text-button" onClick={props.download}>Download video</Button>
    </div></Show>
  </div>;
}
