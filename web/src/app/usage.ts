import { view } from "./state.ts";
export { formatTimestamp as reportTime } from "../shared/format.ts";

export const contextPercent = () => view.usage?.context
  ? Math.round(view.usage.context.currentTokens / view.usage.context.tokenLimit * 100) : null;
export const tokenCount = (value: number | undefined) => value === undefined ? "Not reported" : value.toLocaleString();
