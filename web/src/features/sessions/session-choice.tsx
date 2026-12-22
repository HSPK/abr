import { sessionIndicator } from "../../domain/model.ts";
import type { SessionIndicatorInput } from "../../domain/types.ts";

export function SessionDot(props: { session?: SessionIndicatorInput }) {
  const indicator = () => props.session ? sessionIndicator(props.session) : { state: "offline", label: "Unavailable" };
  return <i class="session-indicator" data-state={indicator().state} title={indicator().label} aria-hidden="true" />;
}

export function sessionChoice(session: SessionIndicatorInput & { id: string; title: string }) {
  return {
    value: session.id, label: session.title || "Untitled session", hint: session.status,
    icon: () => <SessionDot session={session} />,
  };
}
