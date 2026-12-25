declare const __ERGA_WEB_BUILD__: { builtAt: string };

export function loadSourceView(): Promise<typeof import("./source-view.ts")> {
  if (import.meta.env.DEV) return import("./source-view.ts");
  // An installed worker may still serve the previous editor at the unversioned URL.
  const url = `/assets/source-view.js?build=${Date.parse(__ERGA_WEB_BUILD__.builtAt)}`;
  return import(/* @vite-ignore */ url);
}
