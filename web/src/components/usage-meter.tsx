import "./usage-meter.css";

export function UsageMeter(props: { label: string; value: number; limit: number }) {
  const percent = () => props.limit > 0 ? Math.min(1, Math.max(0, props.value / props.limit)) * 100 : 0;
  return <div class="context-bar" role="meter" aria-label={props.label} aria-valuemin={0}
    aria-valuemax={Math.max(props.limit, props.value)} aria-valuenow={props.value}>
    <span style={{ width: `${percent()}%` }} />
  </div>;
}
