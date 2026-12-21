import { For, Show, createMemo, type JSX } from "solid-js";
import { issuePriorities, type Project } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { textHint } from "../../shared/text-hint.ts";
import { priorities } from "./issues-fields.tsx";
import { issueProgress } from "./issues-model.ts";
import { createMilestoneOrder, MilestoneDate, MilestoneMark, MilestoneStats } from "./milestones.tsx";
import { PlanSection } from "./plan-section.tsx";
import type { PlanningProps } from "./plan.ts";
import "./issue-insights.css";

export type IssueWorkspace = PlanningProps & { children: JSX.Element; saveProject(project: Project): Promise<boolean> };

export function IssueInsights(props: IssueWorkspace & { hidden: boolean; filtered(): void }) {
  const order = createMilestoneOrder(props);
  const progress = createMemo(() => issueProgress(props.plan, props.milestoneId));
  const width = (count: number) => `${count / (progress().total || 1) * 100}%`;
  return <aside id="issue-insights" class="issue-insights" aria-label="Project insights" hidden={props.hidden}>
    <PlanSection title="Properties">
      <div class="issue-project-properties">
        {props.children}
        <span>Priority</span>
        <div class="project-status">
          <SelectControl id="project-priority" label="Project priority" value={props.project.priority ?? "None"}
            options={priorities} sameWidth={false} contentClass="issue-options" disabled={props.disabled}
            onChange={value => {
              const priority = issuePriorities.find(item => item === value);
              if (priority) void props.saveProject({ ...props.project, priority });
            }} />
        </div>
      </div>
    </PlanSection>
    <Show when={props.plan.milestones.length}>
      <PlanSection title="Milestones">
        <div class="inventory-list milestone-list">
          <For each={order.ids()}>{id => {
            const item = () => order.items().get(id)!;
            const stats = createMemo(() => issueProgress(props.plan, id));
            const active = () => props.milestoneId === id;
            return <div class="plan-milestone milestone-filter" {...order.row(id)}>
              <Button class="inventory-row" aria-label={`Filter by ${item().title}`} aria-pressed={active()}
                onClick={event => {
                  if (order.suppress(event)) return;
                  props.filterMilestone(active() ? undefined : id);
                  props.filtered();
                }}>
                <Show when={active()} fallback={<MilestoneMark percent={stats().percent} />}><Icon name="close" /></Show>
                <span class="inventory-title" ref={textHint}>{item().title}</span>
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
  </aside>;
}
