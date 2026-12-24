import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { StoreAccess } from "../storage/store-protocol.js";
import { authorized } from "../shared/transport.js";

export const WEB_SESSION_COOKIE = "abr_session";
export const WEB_SESSION_MAX_AGE_SECONDS = 30 * 24 * 60 * 60;
const WEB_SESSION_SECRET_BYTES = 32;
const WEB_SESSION_HEX_LENGTH = WEB_SESSION_SECRET_BYTES * 2;
const REDACTED = "[redacted]";

export class WebAuthError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export interface AuthenticatedWebSession {
  expiresAt: string;
  pageStateScope: string;
}

export interface SameOriginResult {
  secure: boolean;
}

export class WebAuth {
  readonly credentialFingerprint: string;
  private readonly credentials: ReadonlyArray<{ token: string; fingerprint: string }>;

  constructor(token: string, private readonly store: StoreAccess, loginToken?: string) {
    this.credentialFingerprint = credentialFingerprint(token);
    this.credentials = [
      { token, fingerprint: this.credentialFingerprint },
      ...(loginToken !== undefined && loginToken !== token
        ? [{ token: loginToken, fingerprint: credentialFingerprint(`${token}:${loginToken}`) }] : []),
    ];
  }

  async createSession(request: IncomingMessage): Promise<AuthenticatedWebSession & { cookie: string }> {
    const sameOrigin = this.sameOrigin(request, false);
    const credential = this.credentials.find(value => authorized(request, value.token));
    if (!credential) throw new WebAuthError(401, "Invalid or missing bearer token");
    const secret = randomBytes(WEB_SESSION_SECRET_BYTES).toString("hex");
    const expiresAt = new Date(Date.now() + WEB_SESSION_MAX_AGE_SECONDS * 1000).toISOString();
    await this.store.saveBrowserSession(hashWebSessionSecret(secret), credential.fingerprint, expiresAt);
    return { cookie: sessionCookie(secret, sameOrigin?.secure ?? isDirectTls(request)), expiresAt, pageStateScope: sha256Hex(`abr-page-state:${secret}`) };
  }

  active(sessionHash: string) {
    return this.credentials.some(credential => this.store.validBrowserSession(sessionHash, credential.fingerprint));
  }

  authenticate(request: IncomingMessage, options: { requireOrigin: boolean }): AuthenticatedWebSession & { sessionHash: string } {
    const sameOrigin = this.sameOrigin(request, options.requireOrigin);
    if (request.headers.origin !== undefined && !sameOrigin) throw new WebAuthError(403, "Cross-origin request denied");
    const secret = this.sessionSecret(request);
    if (!secret) throw new WebAuthError(401, "Invalid or missing browser session");
    const hash = hashWebSessionSecret(secret);
    for (const credential of this.credentials) {
      const session = this.store.validBrowserSession(hash, credential.fingerprint);
      if (session) return { sessionHash: hash, expiresAt: session.expiresAt, pageStateScope: sha256Hex(`abr-page-state:${secret}`) };
    }
    throw new WebAuthError(401, "Invalid or missing browser session");
  }

  async revoke(request: IncomingMessage) {
    const secret = this.sessionSecret(request);
    if (!secret) return;
    const hash = hashWebSessionSecret(secret);
    await this.store.revokeBrowserSession(hash);
    return hash;
  }

  clearCookie(request: IncomingMessage): string {
    const sameOrigin = this.sameOrigin(request, true);
    return clearSessionCookie(sameOrigin.secure);
  }

  sameOrigin(request: IncomingMessage, required: true): SameOriginResult;
  sameOrigin(request: IncomingMessage, required: false): SameOriginResult | undefined;
  sameOrigin(request: IncomingMessage, required: boolean): SameOriginResult | undefined;
  sameOrigin(request: IncomingMessage, required: boolean): SameOriginResult | undefined {
    const originHeader = request.headers.origin;
    if (originHeader === undefined) {
      if (required) throw new WebAuthError(403, "Same-origin browser Origin required");
      return undefined;
    }
    if (originHeader === "null") throw new WebAuthError(403, "Cross-origin request denied");
    const host = request.headers.host;
    if (!host || /[\s,]/.test(host)) throw new WebAuthError(403, "Cross-origin request denied");
    let origin: URL;
    try { origin = new URL(originHeader); }
    catch { throw new WebAuthError(403, "Cross-origin request denied"); }
    if ((origin.protocol !== "http:" && origin.protocol !== "https:") ||
        origin.origin !== originHeader ||
        origin.host.toLowerCase() !== host.toLowerCase()) {
      throw new WebAuthError(403, "Cross-origin request denied");
    }
    return { secure: origin.protocol === "https:" || isDirectTls(request) };
  }

  redactJson(serialized: string): string {
    return this.credentials.reduce((value, credential) => redactCredential(value, credential.token), serialized);
  }

  private sessionSecret(request: IncomingMessage): string | undefined {
    return parseSessionCookie(request.headers.cookie);
  }
}

export function credentialFingerprint(token: string): string {
  return sha256Hex(`abr-token:${token}`);
}

export function hashWebSessionSecret(secret: string): string {
  return sha256Hex(`abr-session:${secret}`);
}

export function redactCredential(value: string, token: string): string {
  if (!token) return value;
  const escaped = JSON.stringify(token).slice(1, -1);
  let redacted = value.split(token).join(REDACTED);
  if (escaped !== token) redacted = redacted.split(escaped).join(REDACTED);
  return redacted;
}

function parseSessionCookie(header: string | undefined): string | undefined {
  if (header === undefined || header.length === 0) return undefined;
  let found: string | undefined;
  for (const rawPart of header.split(";")) {
    const part = rawPart.trim();
    if (!part) throw new WebAuthError(401, "Invalid session cookie");
    const separator = part.indexOf("=");
    if (separator <= 0) throw new WebAuthError(401, "Invalid session cookie");
    const name = part.slice(0, separator);
    const value = part.slice(separator + 1);
    if (!/^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/.test(name)) throw new WebAuthError(401, "Invalid session cookie");
    if (name !== WEB_SESSION_COOKIE) continue;
    if (found !== undefined || !new RegExp(`^[a-f0-9]{${WEB_SESSION_HEX_LENGTH}}$`).test(value)) {
      throw new WebAuthError(401, "Invalid session cookie");
    }
    found = value;
  }
  return found;
}

function sessionCookie(secret: string, secure: boolean): string {
  return `${WEB_SESSION_COOKIE}=${secret}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${WEB_SESSION_MAX_AGE_SECONDS}${secure ? "; Secure" : ""}`;
}

function clearSessionCookie(secure: boolean): string {
  return `${WEB_SESSION_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? "; Secure" : ""}`;
}

function isDirectTls(request: IncomingMessage): boolean {
  return "encrypted" in request.socket && request.socket.encrypted === true;
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}
