import "./session-indicator.css";

type IndicatorProps = { title?: string } & (
  | { state: string; label: string; decorative?: false }
  | { state: string | undefined; decorative: true; label?: never }
);

export function SessionIndicator(props: IndicatorProps) {
  return <i class="session-indicator" data-state={props.state} title={props.title}
    role={props.decorative ? undefined : "img"} aria-label={props.label}
    aria-hidden={props.decorative ? "true" : undefined} />;
}
