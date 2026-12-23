import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export function configHome() {
  const override = process.env.ERGA_HOME ?? process.env.ABR_HOME;
  if (override !== undefined) {
    if (!override.trim()) throw new Error("ERGA_HOME must not be empty");
    return override;
  }
  const root = join(homedir(), ".config");
  // Keep the same machine identity and receipts when upgrading an existing install.
  return join(root, existsSync(join(root, "abr", "config.json")) ? "abr" : "erga");
}
