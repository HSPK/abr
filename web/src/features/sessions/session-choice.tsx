import { createMemo } from "solid-js";
import { SessionIndicator } from "../../components/session-indicator.tsx";
import { sessionIndicator } from "../../domain/model.ts";
import type { SessionIndicatorInput } from "../../domain/types.ts";

export function SessionDot(props: { session?: SessionIndicatorInput }) {
  const indicator = createMemo(() => props.session ? sessionIndicator(props.session) : { state: "offline", label: "Unavailable" });
  return <SessionIndicator decorative state={indicator().state} title={indicator().label} />;
}

export function sessionChoice(session: SessionIndicatorInput & { id: string; title: string }) {
  return {
    value: session.id, label: session.title || "Untitled session", hint: session.status,
    icon: () => <SessionDot session={session} />,
  };
}
