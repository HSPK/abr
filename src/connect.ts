import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { AbrClient } from "./client.js";
import { errorMessage, type BridgeEvent, type InputMode, type Session } from "./protocol.js";
import { plainTerminalText } from "./terminal-read.js";

export function selectSession(sessions: Session[], target: string): Session {
  const exact = sessions.find((session) => session.id === target);
  if (exact) return exact;
  const matches = sessions.filter((session) => session.id.includes(target) || session.nativeSessionId === target);
  if (matches.length !== 1) throw new Error(matches.length === 0 ? "Session not found" : "Ambiguous session; use the full ID");
  return matches[0]!;
}

export function formatEvent(event: BridgeEvent): string {
  const clean = plainTerminalText;
  const content = typeof event.data.content === "string" ? event.data.content : undefined;
  if (content !== undefined) return `[${clean(event.type)}]\n${clean(content)}`;
  if (event.type === "permission.requested") return "[permission.requested] Respond in the local Copilot terminal; remote approval is not enabled.";
  if (event.type === "session.error") return `[session.error] ${clean(String(event.data.message ?? "Unknown error"))}`;
  return `[${clean(event.type)}] ${clean(JSON.stringify(event.data))}`;
}

export async function connect(client: AbrClient, target: string, message?: string): Promise<void> {
  const session = selectSession(await client.sessions(), target);
  if (message !== undefined) {
    const receipt = await client.send(session, message);
    console.log(JSON.stringify(receipt, null, 2));
    console.log("Receipt only; accepted/queued does not mean the agent task is complete.");
    return;
  }
  if (!process.stdin.isTTY) throw new Error("Interactive connect requires a terminal; use --message for a single submission");
  console.log(`Connected to ${session.id}\n/quit to disconnect; /interrupt to interrupt; /input auto|enqueue|immediate to choose delivery. /help lists supported web commands.`);
  if (session.capabilities.terminal) console.log("Terminal adapter: best-effort input, not a semantic Copilot message API.");
  const readline = createInterface({ input: process.stdin, output: process.stdout, prompt: "abr> " });
  const abort = new AbortController();
  let cursor = 0;
  let historyEpoch: string | undefined;
  let terminalContent: string | undefined;
  let failed = false;
  let sending = Promise.resolve();
  let inputMode: InputMode = "auto";
  const controls = new Set<Promise<void>>();
  const pending = new Set<string>();
  const watcher = (async () => {
    while (!abort.signal.aborted) {
      try {
        const current = (await client.sessions()).find((item) => item.id === session.id);
        if (!current?.connected || current.generation !== session.generation) {
          throw new Error("Session disconnected or changed; reconnect explicitly before sending more input");
        }
        let changed = false;
        if (session.adapter === "tmux" || session.adapter === "herdr") {
          const snapshot = await client.terminal(session);
          if (snapshot.content !== terminalContent) {
            terminalContent = snapshot.content;
            console.log(`\n[terminal${snapshot.truncated ? "; truncated" : ""}]\n${plainTerminalText(snapshot.content)}`);
            changed = true;
          }
        } else {
          const page = await client.history(session.id, cursor, historyEpoch);
          if (historyEpoch !== undefined && page.historyEpoch !== historyEpoch) {
            throw new Error("Copilot history changed; reconnect before continuing with a different native source");
          }
          historyEpoch = page.historyEpoch;
          for (const item of page.events) console.log(`\n${formatEvent(item.event)}`);
          cursor = page.cursor;
          changed = page.events.length > 0;
        }
        for (const commandId of pending) {
          const { result } = await client.command(commandId);
          if (result.status !== "queued") {
            pending.delete(commandId);
            console.log(`\n${result.status}: ${commandId}${result.error ? ` — ${result.error}` : ""}`);
            if (result.output) console.log(stripVTControlCharacters(result.output).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ""));
          }
        }
        if (changed) readline.prompt(true);
      } catch (error) {
        if (!abort.signal.aborted) {
          console.error(`\n${errorMessage(error)}`);
          failed = true;
          readline.close();
        }
        break;
      }
      try { await sleep(1500, undefined, { signal: abort.signal }); }
      catch (error) { if (!abort.signal.aborted) throw error; }
    }
  })();
  readline.on("line", (line) => {
    if (line === "/quit") { readline.close(); return; }
    if (!line.trim()) { readline.prompt(); return; }
    if (line.startsWith("/input ")) {
      const mode = line.slice(7).trim();
      if (!["auto", "enqueue", "immediate"].includes(mode) ||
          (mode !== "auto" && !session.capabilities.input?.modes.includes(mode as InputMode))) {
        console.error("Choose an advertised input mode: auto, enqueue, or immediate");
      } else {
        inputMode = mode as InputMode;
        console.log(`Input mode: ${inputMode}`);
      }
      readline.prompt();
      return;
    }
    const mode = inputMode;
    const control = line === "/interrupt" || mode === "immediate";
    const operation = (control ? Promise.resolve() : sending).then(async () => {
      if (abort.signal.aborted) return;
      try {
        const result = line === "/interrupt" ? await client.interrupt(session) : await client.send(session, line, mode);
        if (result.status === "queued") pending.add(result.commandId);
        console.log(`${result.status}: ${result.commandId}${result.error ? ` — ${result.error}` : ""}`);
        if (result.output) console.log(stripVTControlCharacters(result.output).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, ""));
      } catch (error) { console.error(errorMessage(error)); }
      readline.prompt();
    });
    if (control) {
      controls.add(operation);
      void operation.finally(() => controls.delete(operation));
    } else sending = operation;
  });
  readline.prompt();
  await new Promise<void>((resolve) => readline.once("close", () => { abort.abort(); resolve(); }));
  await Promise.all([watcher, sending, ...controls]);
  if (failed) process.exitCode = 1;
}
