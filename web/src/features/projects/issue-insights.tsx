import { For, Show, createMemo, type JSX } from "solid-js";
import { issuePriorities, issueScope, milestoneProgress, type Project } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { textHint } from "../../shared/text-hint.ts";
import { priorities } from "./issues-fields.tsx";
import { createMilestoneOrder, MilestoneMark, MilestoneStats } from "./milestones.tsx";
import { PlanSection } from "./plan-section.tsx";
import type { PlanningProps } from "./plan.ts";
import "./issue-insights.css";

export type IssueWorkspace = PlanningProps & { children: JSX.Element; saveProject(project: Project): Promise<boolean> };

export function IssueInsights(props: IssueWorkspace & { hidden: boolean; filtered(): void }) {
  const order = createMilestoneOrder(props);
  const scope = createMemo(() => issueScope(props.plan, props.milestoneId));
  const completed = () => scope().filter(item => item.status === "Done").length;
  const started = () => scope().filter(item => item.status === "In progress" || item.status === "In review").length;
  const width = (count: number) => `${count / (scope().length || 1) * 100}%`;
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
            const title = () => order.items().get(id)?.title;
            const stats = createMemo(() => milestoneProgress(props.plan, id));
            const active = () => props.milestoneId === id;
            return <Button class="inventory-row" {...order.row(id)} aria-label={`Filter by ${title()}`} aria-pressed={active()}
              onClick={event => {
                if (order.suppress(event)) return;
                props.filterMilestone(active() ? undefined : id);
                props.filtered();
              }}>
              <Show when={active()} fallback={<MilestoneMark percent={stats().percent} />}><Icon name="close" /></Show>
              <span class="inventory-title" ref={textHint}>{title()}</span>
              <MilestoneStats progress={stats()} />
            </Button>;
          }}</For>
        </div>
      </PlanSection>
    </Show>
    <PlanSection title="Progress">
      <dl class="issue-stats">
        <div><dt>Scope</dt><dd>{scope().length}</dd></div>
        <div><dt>Started</dt><dd>{started()}</dd></div>
        <div><dt>Completed</dt><dd>{completed()}</dd></div>
      </dl>
      <div class="issue-progress" aria-hidden="true">
        <span style={{ width: width(completed()) }} /><span style={{ width: width(started()) }} />
      </div>
    </PlanSection>
  </aside>;
}
