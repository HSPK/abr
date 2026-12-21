import { For, Show, createMemo, type JSX } from "solid-js";
import { issuePriorities, issueScope, milestoneProgress, type Project } from "../../../../src/protocol/projects.ts";
import { Button, Icon } from "../../components/index.ts";
import { SelectControl } from "../../components/select-control.tsx";
import { priorities } from "./issues-fields.tsx";
import { MilestoneMark, MilestoneStats } from "./milestones.tsx";
import { PlanSection } from "./plan-section.tsx";
import type { PlanningProps } from "./plan.ts";
import "./issue-insights.css";

export type IssueWorkspace = PlanningProps & { children: JSX.Element; saveProject(project: Project): Promise<boolean> };

export function IssueInsights(props: IssueWorkspace & { hidden: boolean; filtered(): void }) {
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
        <div class="inventory-list">
          <For each={props.plan.milestones}>{item => {
            const stats = createMemo(() => milestoneProgress(props.plan, item.id));
            const active = () => props.milestoneId === item.id;
            return <Button class="inventory-row" aria-label={`Filter by ${item.title}`} aria-pressed={active()}
              title={active() ? "Clear milestone filter" : item.title} onClick={() => { props.filterMilestone(active() ? undefined : item.id); props.filtered(); }}>
              <Show when={active()} fallback={<MilestoneMark percent={stats().percent} />}><Icon name="close" /></Show>
              <span class="inventory-title">{item.title}</span>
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
