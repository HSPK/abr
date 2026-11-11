export interface AutomaticInput { kind: "scheduled" | "notification"; label: string; preview: string; body: string }

export function automaticInput(content: string): AutomaticInput | undefined {
  const scheduled = /^\[Scheduled prompt #(\d{1,12})\](?:\s+|$)([\s\S]*)$/.exec(content.trim());
  if (scheduled) return { kind: "scheduled", label: `Scheduled prompt #${scheduled[1]}`, preview: "", body: scheduled[2].trim() };
  const notification = /^<system_notification>\s*([\s\S]*?)\s*<\/system_notification>$/.exec(content.trim());
  if (!notification || /<\/?system_notification>/.test(notification[1])) return;
  const body = notification[1];
  const preview = body.replace(/\s+/g, " ").trim() === "The Visual Studio Code connection is available again. IDE tools are working again."
    ? "VS Code reconnected"
    : body.slice(0, 160).replace(/\s+/g, " ").trim();
  return { kind: "notification", label: "Notification", preview, body };
}
