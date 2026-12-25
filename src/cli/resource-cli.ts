import type { Command } from "commander";
import type { ErgaClient } from "../client.js";
import { printFields, printJson } from "./cli-output.js";

export interface ClientOptions { server?: string; local?: boolean; tokenFile?: string; json?: boolean }
export type ClientFactory = (options: ClientOptions) => Promise<ErgaClient>;

export function connectionOptions(command: Command) {
  return command.option("--server <url>", "Server origin").option("--local", "Use local daemon")
    .option("--token-file <path>", "Access token file");
}

export function integer(value: string) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw new Error("Expected a non-negative safe integer");
  return Number(value);
}

export function display(title: string, value: unknown, json = false) {
  if (json) { printJson(value); return; }
  const fields: [string, string | number | boolean | null | undefined][] = [];
  function visit(input: unknown, path: string) {
    if (input !== null && typeof input === "object") {
      const entries = Object.entries(input);
      if (!entries.length) fields.push([path, Array.isArray(input) ? "(none)" : "(empty)"]);
      for (const [key, item] of entries) visit(item, path ? `${path}.${key}` : key);
    } else fields.push([path, input === undefined || input === null ? input : String(input)]);
  }
  visit(value, "");
  printFields(title, fields);
}

export async function selectMachine(client: Pick<ErgaClient, "inventory">, target: string) {
  if (!target.trim()) throw new Error("Machine ID must not be empty");
  const { machines } = await client.inventory();
  const exact = machines.find(machine => machine.id === target);
  const matches = exact ? [exact] : machines.filter(machine => machine.id.includes(target) || machine.hostname === target);
  if (matches.length !== 1) throw new Error(matches.length ? "Ambiguous machine; use the full ID" : "Machine not found");
  return matches[0]!;
}
