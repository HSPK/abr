import { For, Show, createMemo, createSelector } from "solid-js";
import type { Project } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { textHint } from "../../shared/text-hint.ts";
import { issueProgress } from "./issues-model.ts";
import { createMilestoneOrder, createMilestoneSummary, MilestoneDate, MilestoneMark, MilestoneStats } from "./milestones.tsx";
import { PlanTiming } from "./plan-facts.tsx";
import { PlanSection } from "./plan-section.tsx";
import { ProjectProperties } from "./properties.tsx";
import type { PlanningProps } from "./plan.ts";
import "./issue-insights.css";

export function ProjectInsights(props: PlanningProps & {
  saveProject(project: Project): Promise<boolean>; openActivity(): void;
}) {
  const order = createMilestoneOrder(props);
  const isActive = createSelector(() => props.milestoneId);
  const progress = createMemo<ReturnType<typeof issueProgress>>(previous => {
    const next = issueProgress(props.plan, props.milestoneId);
    return previous?.total === next.total && previous.done === next.done && previous.started === next.started ? previous : next;
  });
  const updates = createMemo(() => props.plan.updates.length);
  const width = (count: number) => `${count / (progress().total || 1) * 100}%`;
  return <>
    <PlanSection title="Properties">
      <div class="issue-project-properties" data-select-surface="inline">
        <ProjectProperties value={props.project} busy={props.disabled} save={props.saveProject} labeled />
        <PlanTiming {...props} labeled />
      </div>
    </PlanSection>
    <Show when={order.items().size}>
      <PlanSection title="Milestones">
        <div class="inventory-list milestone-list">
          <For each={order.ids()}>{id => {
            const item = createMemo(() => order.items().get(id)!, undefined, {
              equals: (a, b) => a?.title === b?.title && a?.targetDate === b?.targetDate,
            });
            const row = order.row(id);
            const stats = createMilestoneSummary(props, id);
            const active = () => isActive(id);
            return <div class="plan-milestone milestone-filter" {...row}>
              <Button class="inventory-row" aria-label={`Filter by ${item().title}`} aria-pressed={active()}
                onClick={event => {
                  if (order.suppress(event)) return;
                  props.filterMilestone(active() ? undefined : id);
                }}>
                <MilestoneMark percent={stats().percent} />
                <span class="inventory-title" ref={textHint}>{item().title}</span>
                <Show when={active()}><Icon name="check" /></Show>
              </Button>
              <MilestoneDate item={item()} compact disabled={props.disabled} change={targetDate => {
                const milestones = props.plan.milestones.map(row => row.id === id ? { ...row, targetDate } : row);
                void props.save({ ...props.plan, milestones });
              }} />
              <MilestoneStats progress={stats()} />
            </div>;
          }}</For>
        </div>
      </PlanSection>
    </Show>
    <PlanSection title="Progress">
      <dl class="issue-stats">
        <div><dt>Scope</dt><dd>{progress().total}</dd></div>
        <div><dt>Started</dt><dd>{progress().started}</dd></div>
        <div><dt>Completed</dt><dd>{progress().done}</dd></div>
      </dl>
      <div class="issue-progress" aria-hidden="true">
        <span style={{ width: width(progress().done) }} /><span style={{ width: width(progress().started) }} />
      </div>
    </PlanSection>
    <PlanSection title="Activity" collapsed>
      <Button class="inventory-row" onClick={props.openActivity}>
        <Icon name="pulse" />
        <span class="inventory-title">{updates()} {updates() === 1 ? "update" : "updates"}</span>
        <Icon name="arrow" />
      </Button>
    </PlanSection>
  </>;
}
