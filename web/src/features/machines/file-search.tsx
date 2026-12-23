import { For, Show, createMemo, createSignal } from "solid-js";
import { Button, Icon, LoadingPlaceholder } from "../../components/index.ts";
import { SearchInput } from "../../components/search-input.tsx";
import type { FileWorkspace } from "./file-workspace.ts";
import { FileIcon } from "./file-icon.tsx";
import { FilePaneNote } from "./file-pane-note.tsx";

export function FileSearch(props: { model: FileWorkspace; openFile(path: string, line: number, column: number): void }) {
  const [query, setQuery] = createSignal("");
  const [regex, setRegex] = createSignal(false);
  const [caseSensitive, setCaseSensitive] = createSignal(false);
  const [glob, setGlob] = createSignal("");
  const groups = createMemo(() => {
    const groups = new Map<string, NonNullable<ReturnType<FileWorkspace["search"]>>["matches"]>();
    for (const match of props.model.search()?.matches ?? []) {
      if (!groups.has(match.path)) groups.set(match.path, []);
      groups.get(match.path)!.push(match);
    }
    return groups;
  });
  return <section class="file-search-pane" aria-label="Search files">
    <form class="file-search-form" autocomplete="off" onSubmit={event => { event.preventDefault(); void props.model.runSearch(query(), { regex: regex(), caseSensitive: caseSensitive(), glob: glob() }); }}>
      <div class="file-search-query"><SearchInput aria-label="Search file contents" placeholder="Search · Enter" value={query()} maxlength="512"
        onInput={event => setQuery(event.currentTarget.value)} />
        <Button class="button icon-button" type="submit" aria-label="Run file search" disabled={!query().trim() || !props.model.capabilities().search}><Icon name="search" /></Button>
      </div>
      <div class="file-search-options">
        <Button class="button text-button" aria-label="Match case" aria-pressed={caseSensitive()} onClick={() => setCaseSensitive(!caseSensitive())}>Aa</Button>
        <Button class="button text-button" aria-label="Use regular expression" aria-pressed={regex()} onClick={() => setRegex(!regex())}>.*</Button>
        <Show when={props.model.searching()}><Button class="button text-button" onClick={() => void props.model.cancelSearch()}>Cancel</Button></Show>
      </div>
      <input aria-label="Files to include" placeholder="Files to include, e.g. *.ts" value={glob()} maxlength="256" onInput={event => setGlob(event.currentTarget.value)} />
    </form>
    <Show when={!props.model.capabilities().search}><FilePaneNote>Update the daemon and install rg to enable file search.</FilePaneNote></Show>
    <div class="file-search-results" aria-busy={props.model.searching()}>
      <Show when={props.model.searching()}><LoadingPlaceholder variant="overlay" label="Searching files" /></Show>
      <Show when={props.model.search()}>{result => <>
        <FilePaneNote role="status">{result().matches.length} matching lines{result().truncated ? " · limited" : ""}</FilePaneNote>
        <Show when={result().notice}><FilePaneNote>{result().notice}</FilePaneNote></Show>
        <For each={[...groups().keys()]}>{path => <details class="file-search-group" open>
          <summary title={path}><FileIcon path={path} /><span>{path.slice(props.model.root().replace(/[\\/]$/, "").length + 1)}</span><span>{groups().get(path)!.length}</span></summary>
          <For each={groups().get(path)}>{match => <Button class="file-search-hit" title={`${path}:${match.line}:${match.column}`}
            onClick={() => props.openFile(path, match.line, match.column)}>
            <span class="file-match-line">{match.line}</span><span class="file-match-copy">
              {match.preview.slice(0, match.matchStart)}<mark>{match.preview.slice(match.matchStart, match.matchEnd)}</mark>{match.preview.slice(match.matchEnd)}
            </span>
          </Button>}</For>
        </details>}</For>
      </>}</Show>
    </div>
    <FilePaneNote class="file-search-foot">rg · respects .gitignore · files ≤ 2 MiB</FilePaneNote>
  </section>;
}
