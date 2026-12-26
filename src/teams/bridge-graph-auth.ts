import { randomUUID } from "node:crypto";
import { readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { PublicClientApplication, type AccountInfo, type AuthenticationResult } from "@azure/msal-node";
import { requirePrivate } from "../shared/config.js";
import type { BridgeGraphConfig } from "./bridge-config.js";

const cacheName = "teams-bridge-graph-cache.json";

function client(config: BridgeGraphConfig) {
  return new PublicClientApplication({
    auth: { clientId: config.clientId, authority: `https://login.microsoftonline.com/${config.tenant}` },
    system: { loggerOptions: { loggerCallback: () => {} } },
  });
}

function scopes(config: BridgeGraphConfig) {
  return config.allowSend ? ["Chat.Read", "ChatMessage.Send"] : ["Chat.Read"];
}

function owner(config: BridgeGraphConfig, account: AccountInfo) {
  return account.tenantId.toLowerCase() === config.tenant && account.localAccountId.toLowerCase() === config.ownerOid;
}

function verify(config: BridgeGraphConfig, result: AuthenticationResult | null) {
  if (!result?.account || !owner(config, result.account) || result.tenantId.toLowerCase() !== config.tenant ||
      result.uniqueId.toLowerCase() !== config.ownerOid) {
    throw new Error("Microsoft Graph sign-in does not match the configured tenant and owner.");
  }
  const granted = result.scopes.map(scope => scope.toLowerCase().replace(/^https:\/\/graph\.microsoft\.com\//, ""));
  if (!result.accessToken || !result.expiresOn || result.expiresOn.getTime() <= Date.now() ||
      !scopes(config).every(scope => granted.includes(scope.toLowerCase()))) {
    throw new Error("Microsoft Graph sign-in expired or lacks the required delegated permissions.");
  }
  return result.accessToken;
}

async function save(home: string, cache: string) {
  const temporary = join(home, `.teams-bridge-graph-${randomUUID()}`);
  try {
    await writeFile(temporary, cache, { mode: 0o600, flag: "wx" });
    await rename(temporary, join(home, cacheName));
  } finally {
    await unlink(temporary).catch(() => {});
  }
}

export async function loginBridgeGraph(config: BridgeGraphConfig, home: string, show: (message: string) => void): Promise<void> {
  await requirePrivate(home, true);
  // Start with an empty cache. A rejected login must never replace the configured owner's credentials.
  const app = client(config);
  const result = await app.acquireTokenByDeviceCode({
    scopes: scopes(config), deviceCodeCallback: response => show(response.message),
  }).catch(() => { throw new Error("Microsoft Graph device sign-in failed. Check the app registration and permissions."); });
  verify(config, result);
  await save(home, app.getTokenCache().serialize());
}

export async function graphToken(config: BridgeGraphConfig, home: string): Promise<string> {
  const path = join(home, cacheName);
  await requirePrivate(home, true);
  try {
    await requirePrivate(path, false);
    const app = client(config), cache = app.getTokenCache();
    const original = await readFile(path, "utf8");
    cache.deserialize(original);
    const matches = (await cache.getAllAccounts()).filter(account => owner(config, account));
    if (matches.length !== 1) throw new Error();
    const result = await app.acquireTokenSilent({ account: matches[0]!, scopes: scopes(config) });
    const token = verify(config, result);
    const updated = cache.serialize();
    if (updated !== original && await readFile(path, "utf8") === original) await save(home, updated);
    return token;
  } catch {
    throw new Error("Microsoft Graph credentials unavailable. Check private cache permissions and sign in again on the server.");
  }
}
