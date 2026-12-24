import { readFileSync } from "node:fs";

const manifest: unknown = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
if (!manifest || typeof manifest !== "object" || !("version" in manifest) || typeof manifest.version !== "string") {
  throw new Error("erga package version is missing");
}
export const version = manifest.version;
export const description = "description" in manifest && typeof manifest.description === "string" ? manifest.description : "erga";
