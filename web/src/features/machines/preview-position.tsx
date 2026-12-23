import { Button, Icon } from "../../components/index.ts";

export function PreviewZoom(props: { value: number; change(value: number): void }) {
  return <div class="preview-zoom">
    <Button class="button icon-button" aria-label="Zoom out" disabled={props.value <= 0.5} onClick={() => props.change(props.value - 0.25)}><Icon name="minus" /></Button>
    <Button class="button" aria-label="Fit to width" onClick={() => props.change(1)}>{Math.round(props.value * 100)}%</Button>
    <Button class="button icon-button" aria-label="Zoom in" disabled={props.value >= 4} onClick={() => props.change(props.value + 0.25)}><Icon name="plus" /></Button>
  </div>;
}

export function PreviewPosition(props: { label: string; current: number; count: number; jump(value: number): void }) {
  return <span class="preview-position">
    <input aria-label={props.label} autocomplete="off" inputmode="numeric" value={props.current}
      onFocus={event => event.currentTarget.select()}
      onKeyDown={event => {
        if (event.isComposing || !["Enter", "Escape"].includes(event.key)) return;
        event.preventDefault(); event.stopPropagation();
        if (event.key === "Escape") event.currentTarget.value = String(props.current);
        event.currentTarget.blur();
      }}
      onBlur={event => {
        const value = Number(event.currentTarget.value);
        if (Number.isInteger(value) && value >= 1 && value <= props.count && value !== props.current) props.jump(value);
        event.currentTarget.value = String(props.current);
      }} />
    <span>/ {props.count}</span>
  </span>;
}
