import type { RuntimeState } from "./runtime-state.ts";
import type { UIElements } from "../shared/dom.ts";
import type { Request } from "../shared/request.ts";
import { RequestFailure, failureMessage } from "../shared/request.ts";
import { isRecord as object } from "../shared/guards.ts";

interface AuthOptions {
  state: RuntimeState;
  ui: UIElements;
  request: Request;
  activate: (scope: string) => void;
  disconnect: (message?: string) => void;
  renderAuth: () => void;
  controls: () => void;
  notice: (id: string, message?: string) => void;
  connection: (message: string) => void;
  prepare?: () => () => void;
}

export function createAuth({ state, ui, request, activate, disconnect, renderAuth, controls, notice, connection, prepare }: AuthOptions) {
  let restoringEpoch: number | undefined;
  function activateSession(data: unknown) {
    if (!object(data) || data.authenticated !== true || typeof data.expiresAt !== "string" ||
        !Number.isFinite(Date.parse(data.expiresAt)) || typeof data.pageStateScope !== "string" || !/^[a-f0-9]{64}$/.test(data.pageStateScope)) {
      throw new RequestFailure("protocol");
    }
    state.authenticated = true;
    state.authRequired = false;
    notice("auth-error");
    state.authBusy = false;
    state.restoring = false;
    state.authenticating = true;
    activate(data.pageStateScope);
  }
  async function restoreSession() {
    if (state.authenticated || state.authBusy || restoringEpoch === state.epoch) return;
    const epoch = state.epoch;
    restoringEpoch = epoch;
    clearTimeout(state.restoreTimer);
    state.restoring = true;
    renderAuth();
    const discard = prepare?.();
    try {
      const data = await request("/api/auth/session", { authorized: false });
      if (epoch === state.epoch) activateSession(data);
      else discard?.();
    } catch (error) {
      discard?.();
      if (epoch !== state.epoch || (error instanceof RequestFailure && error.kind === "cancelled")) return;
      if (error instanceof RequestFailure && error.kind === "auth") disconnect();
      else {
        state.restoring = false;
        notice("auth-error", failureMessage(error));
        connection("Server unavailable");
        if (error instanceof RequestFailure && (error.kind === "network" || error.status >= 500)) {
          state.restoreTimer = setTimeout(() => void restoreSession(), 5000);
        }
      }
    } finally {
      if (restoringEpoch === epoch) restoringEpoch = undefined;
      if (epoch === state.epoch) { state.restoring = false; renderAuth(); }
    }
  }
  async function signIn() {
    if (state.authBusy || state.authenticating || state.restoring) return;
    const token = ui.token.value.trim();
    ui.token.value = "";
    if (!token) { notice("auth-error", "Enter a server access token."); return; }
    clearTimeout(state.restoreTimer);
    state.epoch++;
    const epoch = state.epoch;
    state.authBusy = true;
    notice("auth-error");
    renderAuth();
    try {
      const data = await request("/api/auth/login", { method: "POST", body: {}, authorized: false, loginToken: token });
      if (epoch === state.epoch) activateSession(data);
    } catch (error) {
      if (epoch !== state.epoch || (error instanceof RequestFailure && error.kind === "cancelled")) return;
      state.authenticating = false;
      notice("auth-error", error instanceof RequestFailure && error.kind === "auth"
        ? "Invalid access token. Try again." : failureMessage(error));
    } finally { if (epoch === state.epoch) { state.authBusy = false; renderAuth(); } }
  }
  async function signOut() {
    if (!state.authenticated) { ui.token.focus(); return; }
    if (state.authBusy) return;
    const epoch = state.epoch;
    state.authBusy = true;
    state.signingOut = true;
    renderAuth();
    controls();
    try {
      await request("/api/auth/logout", { method: "POST", body: {}, authorized: false });
      if (epoch === state.epoch) disconnect();
    } catch (error) {
      if (epoch !== state.epoch || (error instanceof RequestFailure && error.kind === "cancelled")) return;
      if (error instanceof RequestFailure && error.kind === "auth") disconnect();
      else notice("signout-notice", "Sign out could not be confirmed.");
    } finally { if (epoch === state.epoch) { state.authBusy = false; state.signingOut = false; renderAuth(); controls(); } }
  }
  return { restoreSession, signIn, signOut };
}
