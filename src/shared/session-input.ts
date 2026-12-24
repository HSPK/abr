import type { Session } from "../protocol.js";

function acceptsLiteralInput(adapter: Session["adapter"] | undefined) {
  return adapter === "claude" || adapter === "codex";
}

export function inputSyntax(adapter: Session["adapter"] | undefined, text: string) {
  const body = text.trimStart();
  const literal = acceptsLiteralInput(adapter);
  // A path like /tmp/file is text, but /model /tmp/file is still a command.
  if (body.startsWith("/") && !(literal && /^\/[^/\s]*\//.test(body))) return "slash";
  return literal ? "literal" : "copilot";
}

// Keep the escape in the editable draft, not in the message delivered to the agent.
export function promptInput(adapter: Session["adapter"], text: string) {
  if (acceptsLiteralInput(adapter) && text.trimStart().startsWith("\\/")) {
    return { text: text.replace(/^(\s*)\\\//, "$1/"), literal: true as const };
  }
  return { text };
}

export function promptDraft({ text, literal }: { text: string; literal?: true | undefined }) {
  return literal ? text.replace(/^(\s*)\//, "$1\\/") : text;
}
