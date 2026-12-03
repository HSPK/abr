import { For, Show, createSignal, createUniqueId } from "solid-js";
import type { SpaceNode } from "../../../../src/protocol/space-protocol.ts";
import { Icon } from "../../components/index.ts";
import { InlineForm } from "./forms.tsx";
import type { Commit } from "./types.ts";
import "./decision.css";

type DecisionActions = { revision: number; commit: Commit; busy: boolean };
const pending = (node?: SpaceNode) => node?.kind === "work" && node.status === "decision" && !node.decisionAnswer;

export function SpaceDecision(props: { node: SpaceNode; busy: boolean; answer(): void }) {
  return <div class="space-decision" onClick={e => e.stopPropagation()}>
    <Show when={pending(props.node)} fallback={<Show when={props.node.decisionAnswer}><strong>Decision: </strong>{props.node.decisionAnswer}</Show>}>
      <button type="button" class="button" disabled={props.busy} onClick={props.answer}><Icon name="edit" />Answer decision</button>
    </Show>
  </div>;
}

export function DecisionForm(props: DecisionActions & { initial: SpaceNode; node?: SpaceNode; close(): void }) {
  const initial = props.initial;
  const [base, setBase] = createSignal(props.revision);
  const [answer, setAnswer] = createSignal("");
  const [error, setError] = createSignal("");
  const group = createUniqueId();
  const current = () => props.node?.id === initial?.id ? props.node : undefined;
  const question = () => current() ?? initial;
  const options = () => question()?.decisionOptions ?? [];
  const valid = () => pending(current()) && answer().trim() && (!options().length || options().includes(answer().trim()));
  const changed = () => props.revision !== base();
  async function record(e: Event) {
    e.preventDefault();
    if (!initial || props.busy || changed() || !valid()) return;
    const saved = await props.commit([{ type: "update", id: initial.id, patch: {
      status: "doing", decisionAnswer: answer().trim(),
    } }], base());
    if (saved) props.close();
    else setError("Could not confirm your decision. Review the current item before trying again.");
  }
  return <InlineForm title="Answer decision" busy={props.busy} close={props.close}>
    <form class="space-form" onSubmit={e => void record(e)}>
      <strong>{question()?.title}</strong>
      <Show when={question()?.body}>{body => <p>{body()}</p>}</Show>
      <Show when={options().length} fallback={<label>Decision answer
        <textarea required maxLength={1024} rows={3} value={answer()} onInput={e => setAnswer(e.currentTarget.value)} />
      </label>}>
        <fieldset class="space-decision-options" aria-label="Decision answer"><legend>Decision answer</legend>
          <For each={options()}>{option => <label><input type="radio" name={group} value={option}
            checked={answer() === option} onChange={() => setAnswer(option)} /> {option}</label>}</For>
        </fieldset>
      </Show>
      <p>Recording your answer moves this item to Doing. It does not send a message or start work.</p>
      <Show when={changed() || error()}><div role="alert" class="space-warning">{changed()
        ? pending(current()) ? "The Space changed. Review the current question and options." : "This item is no longer waiting for a decision."
        : error()}
        <Show when={changed() && pending(current())}><button type="button" class="button" onClick={() => {
          setBase(props.revision); setAnswer(""); setError("");
        }}><Icon name="refresh" />Review current decision</button></Show>
      </div></Show>
      <footer><button type="button" class="button" disabled={props.busy} onClick={props.close}><Icon name="close" />Cancel</button>
        <button type="submit" class="button space-primary" disabled={props.busy || changed() || !valid()}><Icon name="check" />Record decision</button></footer>
    </form>
  </InlineForm>;
}
