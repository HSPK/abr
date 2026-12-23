import { posix } from "node:path";
import postcss from "postcss";
import selectorParser from "postcss-selector-parser";
import ts from "typescript";

// Check the owner, not just the directory: a second wrapper in components/ is still a duplicate.
const classes = new Map([
  ["session-indicator", ["SessionIndicator", "components/session-indicator.tsx"]],
  ["active-filters", ["ActiveFilterChips", "components/chips.tsx"]],
  ["active-filter-chip", ["RemovableChip", "components/chips.tsx"]],
  ["context-bar", ["UsageMeter", "components/usage-meter.tsx"]],
  ["list-loading", ["LoadingPlaceholder", "components/loading.tsx"]],
  ["filter-menu", ["FilterMenu", "components/filter-menu.tsx"]],
  ["select-control-content", ["SelectControl / Picker", "components/select-control.tsx"]],
  ["select-control-option", ["PickerList", "components/select-control.tsx"]],
  ["modal-heading", ["Modal", "components/modal.tsx"]],
  ["file-pane-note", ["FilePaneNote", "features/machines/file-pane-note.tsx"]],
  ["file-tree-error", ["FileTreeError", "features/machines/file-pane-note.tsx"]],
  ["plan-confirm-action", ["PlanConfirmation", "features/projects/plan-section.tsx"]],
  ["file-navigation-actions", ["FileToolbar", "features/machines/file-toolbar.tsx"]],
]);

const surfaces = new Map([
  ["@kobalte/core/dialog", ["Dialog", "Modal", "components/modal.tsx"]],
  ["@kobalte/core/context-menu", ["ContextMenu", "ContextMenuSurface", "components/context-menu-surface.tsx"]],
  ["@kobalte/core/select", ["Select", "SelectControl", "components/select-control.tsx"]],
  ["@kobalte/core/combobox", ["Combobox", "SearchSelectControl", "components/select-control.tsx"]],
]);

// Only inspect statically identifiable values. Never treat JSX text, comments,
// event handlers or substrings of a longer class name as a control.
function* literals(node) {
  if (!node) return;
  if (ts.isStringLiteralLike(node)) yield node.text;
  else if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node) || ts.isAsExpression(node)) yield* literals(node.expression);
  else if (ts.isConditionalExpression(node)) {
    yield* literals(node.whenTrue);
    yield* literals(node.whenFalse);
  } else if (ts.isTemplateExpression(node)) {
    yield node.head.text + node.templateSpans.map(span => `?${span.literal.text}`).join("");
  } else if (ts.isBinaryExpression(node) && [ts.SyntaxKind.AmpersandAmpersandToken,
    ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(node.operatorToken.kind)) {
    yield* literals(node.right);
  }
}

function unwrap(node) {
  while (node && (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) || ts.isSatisfiesExpression(node))) node = node.expression;
  return node;
}

// Unknown spreads do not prove that a button has a name. Accept explicit
// attributes and literal objects, including nested spreads, in source order.
function attributes(node) {
  const values = new Map();
  function collect(properties) {
    for (const prop of properties) {
      if (ts.isJsxSpreadAttribute(prop) || ts.isSpreadAssignment(prop)) {
        const object = unwrap(prop.expression);
        if (ts.isObjectLiteralExpression(object)) collect(object.properties);
      } else if (prop.name && (ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name))) {
        values.set(prop.name.text, prop.initializer ? unwrap(prop.initializer) : undefined);
      }
    }
  }
  collect(node.attributes.properties);
  return values;
}

function hasName(node) {
  if (!node || node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.FalseKeyword ||
      node.kind === ts.SyntaxKind.TrueKeyword || ts.isIdentifier(node) && node.text === "undefined") return false;
  if (ts.isConditionalExpression(node)) return hasName(unwrap(node.whenTrue)) && hasName(unwrap(node.whenFalse));
  return !ts.isStringLiteralLike(node) || Boolean(node.text.trim());
}

function checkTextField(node, tag, attrs, report) {
  const type = attrs.get("type")?.text?.toLowerCase();
  if (tag === "input" && type && !["text", "url", "email", "tel", "password", "search"].includes(type)) return;
  if (attrs.has("readOnly") && (!attrs.get("readOnly") || attrs.get("readOnly").kind === ts.SyntaxKind.TrueKeyword)) return;
  const form = ts.findAncestor(node, parent => ts.isJsxElement(parent) && parent.openingElement.tagName.text === "form");
  const owner = form && !attrs.has("form") ? attributes(form.openingElement) : undefined;
  const value = attrs.has("autocomplete") ? attrs.get("autocomplete") : owner?.get("autocomplete");
  if (value?.text !== "off") report(node, 'set autocomplete="off" on editable text or its enclosing form');
}

function checkElement(node, source, tags, report) {
  const tag = node.tagName.getText(source);
  const owners = new Map();
  function requireOwner(rule) {
    if (rule && rule[1] !== source.fileName) owners.set(rule[1], rule[0]);
  }
  let iconButton = false;
  function checkClass(token) {
    if (token === "icon-button") iconButton = true;
    requireOwner(classes.get(token));
  }
  requireOwner(tags.get(tag));
  if (tag === "meter") requireOwner(classes.get("context-bar"));
  if (tag === "select") requireOwner(classes.get("select-control-content"));
  const attrs = attributes(node);
  if (tag === "input" || tag === "textarea") checkTextField(node, tag, attrs, report);
  for (const [name, initializer] of attrs) {
    if (!initializer) continue;
    if (name === "classList" && ts.isObjectLiteralExpression(initializer))
      for (const entry of initializer.properties) checkClass(entry.name?.text);
    if (!["class", "className", "role", "type"].includes(name)) continue;
    for (const value of literals(initializer)) {
      if (tag === "input" && (name === "type" && value.toLowerCase() === "search" || name === "role" && value === "searchbox"))
        requireOwner(["SearchInput", "components/search-input.tsx"]);
      if (name === "role" && value === "meter") requireOwner(classes.get("context-bar"));
      if (name === "class" || name === "className") {
        for (const token of value.split(/\s+/)) checkClass(token);
      }
    }
  }
  if (iconButton && (tag === "button" || tag === "Button") &&
      !hasName(attrs.get("aria-label")) && !hasName(attrs.get("aria-labelledby")))
    report(node, "icon-button needs aria-label or aria-labelledby");
  for (const [owner, control] of owners) report(node, `use ${control} from ${owner}`);
}

export function checkComponent(file, text, report) {
  const component = file.startsWith("components/"), shared = file.startsWith("shared/");
  if (!component && !shared && !file.endsWith(".tsx") && !text.includes("clipboard") && !text.includes("execCommand")) return;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
  const tags = new Map();
  const line = node => source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
  const diagnostic = (node, message) => report(`line ${line(node)}: ${message}`);
  if (shared && file.endsWith(".tsx")) report("shared/ is non-visual; put JSX in components/ or features/");
  function dependency(node) {
    if (!node || !ts.isStringLiteralLike(node) || !node.text.startsWith(".")) return;
    const target = posix.join(posix.dirname(file), node.text);
    if (component && target.startsWith("features/"))
      report(`shared components must not import feature code (${node.text}, line ${line(node)})`);
    if (component && target.startsWith("app/") && !(target === "app/state.ts" &&
        (file === "components/modal.tsx" || file === "components/notice.tsx")))
      report(`line ${line(node)}: pass application state to shared controls through props (${node.text})`);
    if (shared && /^(features|components|app)\//.test(target))
      report(`shared helpers must not import UI code (${node.text}, line ${line(node)})`);
  }
  for (const statement of source.statements) {
    if (file === "components/index.ts" && (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier))
      report(`line ${line(statement)}: components/index.ts must only re-export primitives`);
    if (!ts.isImportDeclaration(statement) && !ts.isExportDeclaration(statement)) continue;
    dependency(statement.moduleSpecifier);
    if (!ts.isImportDeclaration(statement)) continue;
    const surface = surfaces.get(statement.moduleSpecifier.text);
    const bindings = statement.importClause?.namedBindings;
    if (!surface || !bindings || !ts.isNamedImports(bindings)) continue;
    for (const item of bindings.elements) {
      if ((item.propertyName ?? item.name).text === surface[0]) tags.set(`${item.name.text}.Content`, surface.slice(1));
    }
  }
  function visit(node) {
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) dependency(node.arguments[0]);
      if (file !== "shared/clipboard.ts" && ts.isPropertyAccessExpression(node.expression)) {
        const { name, expression } = node.expression;
        if (name.text === "writeText" && ts.isPropertyAccessExpression(expression) && expression.name.text === "clipboard" ||
            name.text === "execCommand" && expression.getText(source) === "document" && node.arguments[0]?.text === "copy")
          report(`line ${line(node)}: use copyText from shared/clipboard.ts`);
      }
    }
    if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) dependency(node.argument.literal);
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) checkElement(node, source, tags, diagnostic);
    ts.forEachChild(node, visit);
  }
  visit(source);
}

const sharedTokens = new Set(["--sidebar-row-height", "--row-gap", "--menu-item-gap", "--field-height",
  "--button-height", "--radius", "--hover", "--selected", "--panel", "--surface", "--popup-edge", "--indicator-color"]);
const sharedSelectors = new Set([".button", ".button.primary", ".icon-button", ".chip", ".inventory-row",
  ".context-menu", ".context-item", ".menu-row", ".select-control-trigger"]);
for (const [name, [, owner]] of classes) if (owner.startsWith("components/")) sharedSelectors.add(`.${name}`);

const selectors = selectorParser();
const alternatives = node => node.type === "pseudo" && [":is", ":where"].includes(node.value);
function unscopedControl(selector, inherited = []) {
  // State modifiers, including :not(:disabled), don't give a shared button a feature scope.
  if (selector.nodes.some(node => ["id", "combinator", "nesting"].includes(node.type))) return false;
  const names = inherited.concat(selector.nodes.filter(node => node.type === "class").map(node => `.${node.value}`));
  const choices = selector.nodes.filter(alternatives);
  if (choices.length) return choices.every(group => group.nodes.some(option => unscopedControl(option, names)));
  return sharedSelectors.has(names.sort().join(""));
}

function triggerState(selector, parent) {
  const start = selector.nodes.findLastIndex(node => node.type === "combinator") + 1;
  let trigger = false, interactive = false;
  for (const node of selector.nodes.slice(start)) {
    if (node.type === "class" && node.value === "select-control-trigger") trigger = true;
    if (node.type === "pseudo" && [":hover", ":focus", ":focus-visible", ":focus-within", ":active"].includes(node.value) ||
        node.type === "attribute" && ["data-expanded", "aria-expanded"].includes(node.attribute)) interactive = true;
    if (node.type === "nesting" && parent) {
      trigger ||= parent.trigger;
      interactive ||= parent.interactive;
    }
    if (alternatives(node)) for (const choice of node.nodes) {
      const nested = triggerState(choice, parent);
      trigger ||= nested.trigger;
      interactive ||= nested.interactive;
    }
  }
  return { trigger, interactive };
}

export function checkComponentStyles(file, text, report) {
  if (!file.startsWith("features/") && !file.startsWith("app/")) return;
  const css = postcss.parse(text, { from: file });
  const states = new Map();
  css.walk(node => {
    let parent = node.parent;
    while (parent && parent.type !== "rule") parent = parent.parent;
    if (node.type === "decl") {
      if (sharedTokens.has(node.prop)) report(`line ${node.source.start.line}: define shared token ${node.prop} in styles/ or components/`);
      if (/^(background(?:-color)?|box-shadow|border-color)$/.test(node.prop) &&
          states.get(parent)?.some(state => state.trigger && state.interactive))
        report(`line ${node.source.start.line}: use data-select-surface instead of overriding select interaction styles`);
      return;
    }
    if (node.type !== "rule") return;
    const current = [];
    for (const selector of selectors.astSync(node.selector).nodes) {
      if (!parent && unscopedControl(selector))
        report(`line ${node.source.start.line}: scope ${selector.toString().trim()} to a feature or move its base style to components/`);
      for (const outer of states.get(parent) ?? [undefined]) current.push(triggerState(selector, outer));
    }
    states.set(node, current);
  });
}
