import { view } from "../app/state.ts";

export interface NoticeProps { id: string; class?: string; alert?: boolean }
export function Notice(props: NoticeProps) {
  return <p id={props.id} class={props.class ?? "field-help"} role={props.alert ? "alert" : "status"}
    hidden={!view.notices[props.id]}>{view.notices[props.id]}</p>;
}
