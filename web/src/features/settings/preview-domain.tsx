import { createSignal, onMount, Show } from "solid-js";
import { previewDomain, previewSettings, type PreviewSettingsUpdate } from "../../../../src/protocol/browser-preview.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { Button, PreferenceRow } from "../../components/index.ts";
import { inlineEditKey } from "../../shared/inline-edit.ts";
import { failureMessage, RequestFailure } from "../../shared/request.ts";
import { loadedPreviewDomain } from "../browser/preview-connection.ts";

export function PreviewDomainSettings(props: { request: ApplicationActions["previewSettings"] }) {
  const [saved, setSaved] = createSignal<string>();
  const [automatic, setAutomatic] = createSignal(false);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal("");
  const secure = location.protocol === "https:";
  async function refresh(update?: PreviewSettingsUpdate) {
    setBusy(true);
    setError("");
    try {
      const result = previewSettings.safeParse(await props.request(update));
      if (!result.success) throw new RequestFailure("protocol");
      setSaved(result.data.domain);
      setAutomatic(result.data.automatic);
    } catch (cause) {
      setError(cause instanceof RequestFailure && cause.sourceMessage || failureMessage(cause));
    } finally { setBusy(false); }
  }
  onMount(() => void refresh());
  function save(input: HTMLInputElement) {
    const previous = saved();
    if (previous === undefined || !secure || busy()) return;
    const parsed = previewDomain.safeParse(input.value);
    if (!parsed.success) { setError("Enter a domain without a protocol, port or path."); return; }
    input.value = parsed.data;
    setError("");
    if (parsed.data !== previous) void refresh({ domain: parsed.data, previous, previousAutomatic: automatic() });
  }
  return <PreferenceRow label="Preview domain" for="browser-preview-domain" busy={busy()}
    description={<Show when={error()} fallback={
      <Show when={!secure} fallback={<>
        <Show when={saved() && saved() !== loadedPreviewDomain()}>
          <p class="field-help" role="status">Reload erga to use the new domain.</p>
        </Show>
        <Show when={saved() !== undefined}>
          <Show when={automatic()} fallback={
            <Button class="button text-button" disabled={busy()} onClick={() =>
              void refresh({ domain: null, previous: saved()!, previousAutomatic: false })}>Use automatic</Button>
          }>
            <p class="field-help">{saved() ? "Automatic" : "Enter a domain to enable previews."}</p>
          </Show>
        </Show>
      </>}><p class="field-help">Edit on the HTTPS console.</p></Show>
    }><p class="field-help" role="alert">{error()}</p></Show>}>
    <input id="browser-preview-domain" type="text" autocomplete="off" autocapitalize="off" spellcheck={false}
      placeholder="example.com" maxlength={212} value={saved() ?? ""} disabled={!secure || saved() === undefined || busy()}
      aria-invalid={!!error()} onBlur={event => save(event.currentTarget)}
      onKeyDown={event => inlineEditKey(event, () => { event.currentTarget.value = saved() ?? ""; setError(""); })} />
  </PreferenceRow>;
}
