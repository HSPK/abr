import { Match, Switch } from "solid-js";
import type { ModelProvider } from "../../domain/model-identity.ts";

/** Renders the local monochrome brand mark for a resolved model provider. */
export function ModelBrandIcon(props: { provider: ModelProvider; class?: string }) {
  const iconClass = () => `copilot-avatar-icon model-brand-icon${props.class ? ` ${props.class}` : ""}`;
  return <Switch fallback={<span class={iconClass()} data-model-provider="copilot" aria-hidden="true" />}>
    <Match when={props.provider === "openai"}>
      <svg class={iconClass()} data-model-provider="openai" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M22.28 9.82a5.98 5.98 0 0 0-.52-4.91 6.05 6.05 0 0 0-6.51-2.9A6.07 6.07 0 0 0 4.98 4.18a5.98 5.98 0 0 0-4 2.9 6.05 6.05 0 0 0 .74 7.1 5.98 5.98 0 0 0 .51 4.91 6.05 6.05 0 0 0 6.51 2.9A5.98 5.98 0 0 0 13.26 24a6.06 6.06 0 0 0 5.77-4.21 5.99 5.99 0 0 0 4-2.9 6.06 6.06 0 0 0-.75-7.07ZM13.26 22.43a4.48 4.48 0 0 1-2.88-1.04l.14-.08 4.78-2.76a.8.8 0 0 0 .39-.68v-6.74l2.02 1.17a.07.07 0 0 1 .04.05v5.58a4.5 4.5 0 0 1-4.49 4.5ZM3.6 18.3a4.47 4.47 0 0 1-.54-3.01l.14.09 4.78 2.76a.77.77 0 0 0 .78 0l5.84-3.37v2.33a.08.08 0 0 1-.03.06l-4.84 2.79a4.5 4.5 0 0 1-6.13-1.65ZM2.34 7.9a4.49 4.49 0 0 1 2.37-1.97V11.6a.77.77 0 0 0 .39.68l5.81 3.35-2.02 1.17a.08.08 0 0 1-.07 0l-4.83-2.79A4.5 4.5 0 0 1 2.34 7.9Zm16.6 3.86-5.84-3.38 2.02-1.16a.08.08 0 0 1 .07 0l4.83 2.79a4.49 4.49 0 0 1-.68 8.1v-5.68a.79.79 0 0 0-.4-.67Zm2.01-3.02-.14-.09-4.77-2.78a.78.78 0 0 0-.79 0L9.41 9.23V6.9a.07.07 0 0 1 .03-.06l4.83-2.79a4.5 4.5 0 0 1 6.68 4.66ZM8.31 12.86 6.29 11.7a.08.08 0 0 1-.04-.06V6.07a4.5 4.5 0 0 1 7.38-3.45l-.14.08-4.78 2.76a.8.8 0 0 0-.4.68v6.72Zm1.1-2.37 2.6-1.5 2.6 1.5v3l-2.6 1.5-2.6-1.5v-3Z" />
      </svg>
    </Match>
    <Match when={props.provider === "gemini"}>
      <svg class={iconClass()} data-model-provider="gemini" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
        <path d="M12 1.5c.6 5.48 5.02 9.9 10.5 10.5-5.48.6-9.9 5.02-10.5 10.5-.6-5.48-5.02-9.9-10.5-10.5C6.98 11.4 11.4 6.98 12 1.5Z" />
      </svg>
    </Match>
    <Match when={props.provider === "claude"}>
      <svg class={iconClass()} data-model-provider="claude" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
        <path d="M12 2.5v19M2.5 12h19M5.28 5.28l13.44 13.44M18.72 5.28 5.28 18.72" />
      </svg>
    </Match>
    <Match when={props.provider === "grok"}>
      <svg class={iconClass()} data-model-provider="grok" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M4.5 19.5 19.5 4.5M8.2 5.2a7.5 7.5 0 1 0 10.6 10.6" />
      </svg>
    </Match>
  </Switch>;
}
