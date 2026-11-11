import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";

export async function createTerminalDisplay(host: HTMLElement, fontSize: number, preferWebgl: boolean, cancelled: () => boolean, link: (uri: string) => void) {
  await Promise.all([
    document.fonts.load(`${fontSize}px "IBM Plex Mono"`),
    document.fonts.load(`500 ${fontSize}px "IBM Plex Mono"`),
  ]).catch(() => {});
  if (cancelled()) return undefined;
  const terminal = new Terminal({
    allowProposedApi: true,
    fontFamily: '"IBM Plex Mono", ui-monospace, monospace',
    fontSize, fontWeight: 400, fontWeightBold: 500, lineHeight: 1.2,
    cursorStyle: "bar", cursorInactiveStyle: "outline", cursorBlink: false, scrollback: 2000,
    theme: { background: "#111318", foreground: "#d8dee9", cursor: "#d8dee9",
      cursorAccent: "#111318", selectionBackground: "#394253", selectionInactiveBackground: "#2b303b" },
    linkHandler: { activate: (_event, uri) => link(uri) },
  });
  const fit = new FitAddon(), search = new SearchAddon();
  terminal.loadAddon(fit);
  terminal.loadAddon(search);
  terminal.loadAddon(new WebLinksAddon((_event, uri) => link(uri)));
  try {
    terminal.open(host);
    host.dataset.renderer = "dom";
    if (preferWebgl) {
      const webgl = new WebglAddon();
      try {
        terminal.loadAddon(webgl);
        host.dataset.renderer = "webgl";
        webgl.onContextLoss(() => { webgl.dispose(); host.dataset.renderer = "dom"; });
      } catch {
        try { webgl.dispose(); } catch {}
      }
    }
    return { terminal, fit, search };
  } catch (error) { terminal.dispose(); throw error; }
}
