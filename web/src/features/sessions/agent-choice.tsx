import { createEffect, createSignal, on, onCleanup } from "solid-js";
import type { NativeLaunch } from "../../../../src/protocol/agent-settings.ts";
import type { ApplicationActions } from "../../app/contracts.ts";
import { Picker } from "../../components/select-control.tsx";

export type AgentChoice = NativeLaunch & { model: string };
const labels = { codex: "Codex", claude: "Claude Code" };
const agents = ["codex", "claude"] as const;

export function AgentSelect(props: {
  id: string; machine: string; request: ApplicationActions["machineRequest"];
  value?: AgentChoice; change(value?: AgentChoice): void; disabled?: boolean;
  open?: boolean; onOpenChange?(open: boolean): void;
}) {
  const [choices, setChoices] = createSignal<Partial<Record<NativeLaunch["agent"], AgentChoice | null>>>({});
  let controller: AbortController | undefined;
  createEffect(on(() => props.machine, () => {
    setChoices({});
    onCleanup(() => controller?.abort());
  }));
  function check() {
    controller?.abort();
    const machine = props.machine, { signal } = controller = new AbortController();
    setChoices({});
    for (const agent of agents) {
      void props.request(machine, { operation: "agent-settings", agent, checkLaunch: true }, signal).then(reply => {
        if (signal.aborted || machine !== props.machine) return;
        const result = reply.operation === "agent-settings" && reply.agent === agent && reply.launchReady
          ? { agent, revision: reply.revision, model: reply.model } : null;
        setChoices(current => ({ ...current, [agent]: result }));
      }).catch(() => {
        if (!signal.aborted && machine === props.machine) setChoices(current => ({ ...current, [agent]: null }));
      });
    }
  }
  const selected = () => {
    const value = props.value;
    if (!value) return "copilot";
    const current = choices()[value.agent];
    return current && current.revision !== value.revision ? undefined : value.agent;
  };
  return <Picker id={props.id} label="Agent" search="Find an agent" value={selected()}
    placeholder={props.value && labels[props.value.agent]} open={props.open} disabled={props.disabled || !props.machine}
    onOpenChange={open => { props.onOpenChange?.(open); if (open) check(); }}
    options={[{ value: "copilot", label: "Copilot" }, ...agents.map(agent => {
      const choice = choices()[agent];
      return { value: agent, label: labels[agent], disabled: !choice,
        detail: choice === undefined ? "Checking…" : choice ? choice.model || "CLI default" : "Unavailable",
        hint: choice === null ? "Enable the agent, sign in or test the API and save a default model in Settings." : undefined };
    })]}
    onChange={value => {
      if (value === "copilot") props.change();
      else if (value === "codex" || value === "claude") {
        const choice = choices()[value];
        if (choice) props.change(choice);
      }
    }} />;
}
