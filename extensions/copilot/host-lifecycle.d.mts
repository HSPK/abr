export function hostClose(host?: Pick<NodeJS.Process, "ppid" | "platform" | "kill">): (() => Promise<void>) | undefined;
