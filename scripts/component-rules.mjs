import { posix } from "node:path";
import postcss from "postcss";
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

function checkElement(node, source, tags, report) {
  const tag = node.tagName.getText(source);
  const owners = new Map();
  function requireOwner(rule) {
    if (rule && rule[1] !== source.fileName) owners.set(rule[1], rule[0]);
  }
  let iconButton = false, named = false;
  function checkClass(token) {
    if (token === "icon-button") iconButton = true;
    requireOwner(classes.get(token));
  }
  requireOwner(tags.get(tag));
  if (tag === "meter") requireOwner(classes.get("context-bar"));
  if (tag === "select") requireOwner(classes.get("select-control-content"));
  for (const attr of node.attributes.properties) {
    if (ts.isJsxSpreadAttribute(attr)) { named = true; continue; }
    if (!attr.initializer) continue;
    const name = attr.name.getText(source);
    if (name === "aria-label" || name === "aria-labelledby") {
      if (!ts.isStringLiteral(attr.initializer) || attr.initializer.text.trim()) named = true;
    }
    if (name === "classList" && ts.isJsxExpression(attr.initializer) && attr.initializer.expression &&
        ts.isObjectLiteralExpression(attr.initializer.expression)) {
      for (const entry of attr.initializer.expression.properties) checkClass(entry.name?.text);
    }
    if (!["class", "className", "role", "type"].includes(name)) continue;
    for (const value of literals(attr.initializer)) {
      if (name === "type" && tag === "input" && value.toLowerCase() === "search")
        requireOwner(["SearchInput", "components/search-input.tsx"]);
      if (name === "role" && value === "meter") requireOwner(classes.get("context-bar"));
      if (name === "class" || name === "className") {
        for (const token of value.split(/\s+/)) checkClass(token);
      }
    }
  }
  if (iconButton && !named && (tag === "button" || tag === "Button"))
    report(node, "icon-button needs aria-label or aria-labelledby");
  for (const [owner, control] of owners) report(node, `use ${control} from ${owner}`);
}

export function checkComponent(file, text, report) {
  const component = file.startsWith("components/"), shared = file.startsWith("shared/");
  if (!component && !shared && !file.endsWith(".tsx") && !text.includes("clipboard") && !text.includes("execCommand")) return;
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false);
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

export function checkComponentStyles(file, text, report) {
  if (!file.startsWith("features/") && !file.startsWith("app/")) return;
  const css = postcss.parse(text, { from: file });
  css.walkDecls(decl => {
    if (sharedTokens.has(decl.prop)) report(`line ${decl.source.start.line}: define shared token ${decl.prop} in styles/ or components/`);
  });
  css.walkRules(rule => {
    for (let parent = rule.parent; parent; parent = parent.parent) if (parent.type === "rule") return;
    for (const selector of rule.selectors) {
      const base = selector.replace(/(?::(?:hover|focus|focus-visible|active|disabled|:before|:after))+$/, "");
      if (sharedSelectors.has(base))
        report(`line ${rule.source.start.line}: scope ${selector} to a feature or move its base style to components/`);
    }
  });
}
