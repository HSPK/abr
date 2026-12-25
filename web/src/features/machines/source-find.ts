import { SearchQuery, closeSearchPanel, findNext, findPrevious, getSearchQuery, setSearchQuery } from "@codemirror/search";
import { EditorView, runScopeHandlers, type Panel } from "@codemirror/view";

export function sourceFind(view: EditorView): Panel {
  const dom = document.createElement("div"), input = document.createElement("input"), count = document.createElement("output");
  dom.className = "file-find";
  dom.setAttribute("role", "search");
  dom.setAttribute("aria-label", "Find in file");
  input.placeholder = "Find";
  input.setAttribute("aria-label", "Find in file");
  input.setAttribute("main-field", "true");
  input.autocomplete = "off"; input.spellcheck = false;
  dom.append(input);
  let query = getSearchQuery(view.state);
  let knownEmpty: SearchQuery | undefined;
  let matches: { from: number; to: number }[] = [];
  function button(label: string, text: string, action: () => void) {
    const button = document.createElement("button");
    button.type = "button"; button.setAttribute("aria-label", label);
    button.textContent = text; button.onclick = action; dom.append(button);
    return button;
  }
  function commit(changes: { caseSensitive?: boolean; wholeWord?: boolean; regexp?: boolean } = {}) {
    const next = new SearchQuery({ ...query, search: input.value, ...changes });
    const anchor = view.state.selection.main.from;
    let result = next.valid ? next.getCursor(view.state, anchor).next() : undefined;
    // Only an unsplit search rules out matches spanning the selection anchor.
    knownEmpty = anchor === 0 && result?.done ? next : undefined;
    if (result?.done && anchor) result = next.getCursor(view.state, 0, anchor).next();
    const match = result && !result.done ? result.value : undefined;
    view.dispatch({ effects: [setSearchQuery.of(next), ...(match ? [EditorView.scrollIntoView(match.from)] : [])],
      ...(match ? { selection: { anchor: match.from, head: match.to } } : {}) });
  }
  input.oninput = () => commit();
  const options = ([
    ["caseSensitive", "Match case", "Aa"], ["wholeWord", "Match whole word", "ab"], ["regexp", "Use regular expression", ".*"],
  ] as const).map(([key, label, icon]) => {
    const element = button(label, icon, () => { commit({ [key]: !query[key] }); input.focus(); });
    return { key, element };
  });
  dom.append(count);
  button("Previous match", "↑", () => findPrevious(view));
  button("Next match", "↓", () => findNext(view));
  button("Close find", "×", () => closeSearchPanel(view));
  dom.onkeydown = event => {
    if (event.isComposing) return;
    if (event.key === "Enter" && event.target === input) (event.shiftKey ? findPrevious : findNext)(view);
    else if (!runScopeHandlers(view, event, "search-panel")) return;
    event.preventDefault(); event.stopPropagation();
  };
  function update(recount: boolean) {
    if (recount) {
      query = getSearchQuery(view.state);
      if (input.value !== query.search) input.value = query.search;
      for (const { key, element } of options) element.setAttribute("aria-pressed", String(query[key]));
      matches = [];
      if (query.valid && query !== knownEmpty) {
        const cursor = query.getCursor(view.state);
        while (matches.length <= 1000) {
          const next = cursor.next();
          if (next.done) break;
          matches.push({ from: next.value.from, to: next.value.to });
        }
      }
    }
    const selection = view.state.selection.main;
    const index = matches.findIndex(match => match.from === selection.from && match.to === selection.to);
    count.textContent = !query.search ? "" : !query.valid ? "Invalid regex" : !matches.length ? "No results"
      : `${index < 0 ? "" : `${index + 1} / `}${matches.length > 1000 ? "1000+" : matches.length}`;
  }
  update(true);
  function avoidMatch() {
    if (!query.valid || view.state.selection.main.empty) return;
    view.requestMeasure({
      key: dom,
      read() {
        // CodeMirror scrolls after measurement, bringing offscreen hits to the nearest edge.
        const selection = view.state.selection.main;
        const offset = view.documentPadding.top - view.scrollDOM.scrollTop;
        const clearance = dom.offsetHeight + 8;
        if (view.lineBlockAt(selection.from).top + offset < clearance) return true;
        if (view.lineBlockAt(selection.to).bottom + offset > view.scrollDOM.clientHeight - clearance) return false;
        return dom.hasAttribute("data-bottom");
      },
      write(bottom) { dom.toggleAttribute("data-bottom", bottom); },
    });
  }
  return { dom, top: true, mount() { input.focus({ preventScroll: true }); input.select(); avoidMatch(); },
    update(change) {
      if (change.docChanged) knownEmpty = undefined;
      const recount = change.docChanged || !query.eq(getSearchQuery(change.state));
      if (recount || change.selectionSet) update(recount);
      if (recount || change.selectionSet || change.geometryChanged) avoidMatch();
    } };
}
