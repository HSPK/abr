/** Live ID lookups: dialog controls only exist while their Solid portal is open. */
export interface UIElements {
  [id: string]: HTMLElement;
  events: HTMLElement;
  "history-empty": HTMLElement;
  "history-source-notice": HTMLElement;
  "history-source-message": HTMLElement;
  "history-progress": HTMLElement;
  "history-footer": HTMLElement;
  "history-loading": HTMLElement;
  "history-syncing": HTMLElement;
  "user-message-markers": HTMLElement;
  "user-index-empty": HTMLElement;
  "user-message-rail": HTMLElement;
  "user-overview": HTMLElement;
  "user-index-panel": HTMLElement;
  "user-index-search": HTMLInputElement;
  "user-message-preview": HTMLElement;
  "user-preview-time": HTMLElement;
  "user-preview-text": HTMLElement;
  "auth-form": HTMLFormElement;
  "message-form": HTMLFormElement;
  token: HTMLInputElement;
  message: HTMLTextAreaElement;
  "session-search": HTMLInputElement;
  "machine-search": HTMLInputElement;
  "session-name": HTMLInputElement;
  "session-tags": HTMLInputElement;
  "input-mode": HTMLButtonElement;
  "tool-find-input": HTMLInputElement;
  "model-id": HTMLInputElement;
  "machine-filter": HTMLButtonElement;
  "tag-filter": HTMLButtonElement;
  "machine-status-filter": HTMLButtonElement;
  connect: HTMLButtonElement;
  disconnect: HTMLButtonElement;
  refresh: HTMLButtonElement;
  interrupt: HTMLButtonElement;
  "notifications-tab": HTMLButtonElement;
  "sessions-tab": HTMLButtonElement;
  "machines-tab": HTMLButtonElement;
  "workspace-menu-toggle": HTMLButtonElement;
  "filter-toggle": HTMLButtonElement;
  "clear-status-filter": HTMLButtonElement;
  "clear-machine-filter": HTMLButtonElement;
  "clear-tag-filter": HTMLButtonElement;
  "clear-filters": HTMLButtonElement;
  "reset-filters": HTMLButtonElement;
  "more-sessions": HTMLButtonElement;
  "history-source-retry": HTMLButtonElement;
  "history-status-retry": HTMLButtonElement;
  "user-index-close": HTMLButtonElement;
  "model-settings": HTMLButtonElement;
  "usage-toggle": HTMLButtonElement;
  "input-mode-reset": HTMLButtonElement;
  "clear-machine-search": HTMLButtonElement;
  "more-machines": HTMLButtonElement;
  "copy-workspace": HTMLButtonElement;
  "copy-session": HTMLButtonElement;
  "cancel-interrupt": HTMLButtonElement;
  "confirm-interrupt": HTMLButtonElement;
  "inspector-close": HTMLButtonElement;
  "signout-retry": HTMLButtonElement;
  "inspector-toggle": HTMLButtonElement;
  "user-index-toggle": HTMLButtonElement;
  "theme-toggle": HTMLButtonElement;
  "tool-dialog-close": HTMLButtonElement;
  "tool-find-close": HTMLButtonElement;
  "tool-find-previous": HTMLButtonElement;
  "tool-find-next": HTMLButtonElement;
}

export function popupContains(popup: HTMLElement | null | undefined, target: EventTarget | null): boolean {
  return Boolean(popup && target instanceof Node && (popup.contains(target) ||
    target instanceof Element && target.closest(`[data-popup-owner="${CSS.escape(popup.id)}"]`)));
}
