import { createMemo, Show } from "solid-js";
import { Button, Icon, LoadingPlaceholder } from "../../components/index.ts";
import { sessionToolsView } from "./controller.ts";
import type { ApplicationActions } from "../../app/contracts.ts";

const number = (value: number) => value > 0 && value < .001 ? "<0.001" : value.toLocaleString(undefined, { maximumFractionDigits: 3 });
const unit = (value?: string) => value && value !== "unknown" ? value.replaceAll("_", " ") : "";
export function QuotaUsage(props: { actions: () => ApplicationActions }) {
  const slot = () => sessionToolsView.slots.quota;
  const data = () => { const value = slot().data; return value?.kind === "quota" ? value : undefined; };
  const available = () => sessionToolsView.available.includes("quota");
  const row = createMemo(() => {
    const rows = data()?.rows.filter(item => item.label === "GitHub Copilot · premium_interactions") ?? [];
    return rows.find(item => item.observation === "account_snapshot") ?? rows[0];
  });
  const usedPercent = () => {
    const value = row();
    return value?.quantityKind === "authoritative_budget" && !value.unlimited && value.remainingPercentage !== undefined
      ? Math.max(0, Math.min(100, 100 - value.remainingPercentage)) : undefined;
  };
  return <section class="quota-usage" aria-label="Quota usage">
    <header class="usage-heading"><h3>Quota usage</h3><Button class="button icon-button quota-refresh" aria-label="Refresh quota" title="Refresh quota"
      disabled={!available() || !sessionToolsView.online || slot().loading} aria-busy={slot().loading} onClick={() => props.actions().sessionTools.refresh("quota")}><Icon name="refresh" /></Button></header>
    <Show when={available()} fallback={<p class="field-help">Reload the abr extension to read quota.</p>}>
      <Show when={!sessionToolsView.online || slot().error}><p class="field-help">{!sessionToolsView.online ? "Offline" : slot().error}</p></Show>
      <Show when={!data() && slot().loading}><LoadingPlaceholder variant="inline" label="Loading quota usage" /></Show>
      <Show when={data() && !row()}><p class="field-help">Quota not reported</p></Show>
      <Show when={row()}>{value =>
        <Show when={value().acquisition !== "failed" && value().acquisition !== "unavailable"} fallback={<p class="field-help">Unavailable</p>}>
          <Show when={usedPercent() !== undefined}>
            <div class="context-bar" role="meter" aria-label="Quota used" aria-valuemin={0} aria-valuemax={100} aria-valuenow={usedPercent()}>
              <span style={{ width: `${usedPercent()}%` }} />
            </div>
          </Show>
          <Show when={value().used !== undefined || value().unlimited} fallback={
            <p class="usage-context-values">{value().available !== undefined
              ? `Available: ${number(value().available!)} ${unit(value().unit)}${value().quantityKind === "advisory_balance" ? " · Advisory" : ""}`
              : "Usage not reported"}</p>
          }>
            <p class="usage-context-values">{value().used === undefined ? "" : number(value().used!)}
              {value().unlimited ? `${value().used === undefined ? "" : " used · "}Unlimited` :
                value().limit === undefined ? " used" : ` / ${number(value().limit!)}`} {unit(value().unit)}</p>
          </Show>
          <Show when={value().access === "denied"}><p class="field-help">Access denied</p></Show>
          <Show when={value().resetAt !== undefined}><p class="field-help quota-reset">
            {value().resetEstimated ? "Estimated reset" : "Resets"}: {new Date(value().resetAt!).toLocaleString()}
          </p></Show>
        </Show>
      }</Show>
    </Show>
  </section>;
}
