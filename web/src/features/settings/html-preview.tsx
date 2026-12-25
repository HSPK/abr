import { createSignal, onCleanup, onMount, Show } from "solid-js";
import { previewOrigins } from "../../../../src/protocol/preview-origins.ts";
import { PreferenceRow } from "../../components/index.ts";
import { inlineEditKey } from "../../shared/inline-edit.ts";

const key = "erga.html-preview.v1";
const [preference, setPreference] = createSignal({ enabled: false, origins: [] as string[] });
export { preference as htmlPreview };

export function HtmlPreviewSettings() {
  const [error, setError] = createSignal("");
  const [invalid, setInvalid] = createSignal(false);
  function restore(value: string | null) {
    const settings = value && JSON.parse(value);
    const origins = previewOrigins(typeof settings?.origins === "string" ? settings.origins : "", location.host);
    setPreference({ enabled: settings?.enabled === true && !!origins, origins: origins ?? [] });
    setInvalid(false);
    setError("");
  }
  onMount(() => {
    const read = () => {
      try { restore(localStorage.getItem(key)); }
      catch { restore(null); setError("Could not read HTML preview settings. Static preview is active."); }
    };
    read();
    const sync = (event: StorageEvent) => { if (event.key === key || event.key === null) read(); };
    window.addEventListener("storage", sync);
    onCleanup(() => window.removeEventListener("storage", sync));
  });
  function save(enabled: boolean, origins: string[]) {
    setInvalid(false);
    setPreference({ enabled, origins });
    try {
      localStorage.setItem(key, JSON.stringify({ enabled, origins: origins.join(" ") }));
      setError("");
    } catch { setError("Could not save HTML preview settings. Changes apply to this tab only."); }
  }
  const saved = () => preference().origins.join(", ");
  return <>
    <label class="preference-row">
      <span class="preference-copy"><span class="preference-label">Interactive HTML previews</span>
        <span class="field-help">Run scripts in trusted HTML files in an isolated frame.</span>
        <Show when={error()}><span class="field-help" role="alert">{error()}</span></Show>
      </span>
      <input type="checkbox" role="switch" aria-label="Interactive HTML previews" checked={preference().enabled}
        onChange={event => save(event.currentTarget.checked, preference().origins)} />
    </label>
    <Show when={preference().enabled}>
      <PreferenceRow label="Trusted HTTPS origins" for="html-preview-origins"
        description={<Show when={invalid()} fallback={<p class="field-help">Comma-separated. Leave empty for local files only.</p>}>
          <p class="field-help" role="alert">Enter up to 12 HTTPS origins without paths, wildcards or the erga host.</p>
        </Show>}>
        <input id="html-preview-origins" type="text" autocomplete="off" spellcheck={false} maxlength={1024}
          placeholder="https://cdn.example.com" value={saved()} aria-invalid={invalid()}
          onKeyDown={event => inlineEditKey(event, () => { event.currentTarget.value = saved(); setInvalid(false); })}
          onBlur={event => {
            const origins = previewOrigins(event.currentTarget.value, location.host);
            if (!origins) { setInvalid(true); return; }
            if (origins.join(", ") !== saved()) save(true, origins);
            event.currentTarget.value = saved();
            setInvalid(false);
          }} />
      </PreferenceRow>
    </Show>
  </>;
}
