import { readExtensionConfig, startBridge } from "./runtime.mjs";

try {
  await readExtensionConfig();
  const { joinSession } = await import("@github/copilot-sdk/extension");
  const session = await joinSession();
  const bridge = await startBridge({ session });
  const shutdown = () => {
    void bridge.stop().then(() => process.exit(0)).catch((error) => {
      process.stderr.write(`[abr] Shutdown failed: ${String(error)}\n`);
      process.exit(1);
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
} catch (error) {
  process.stderr.write(`[abr] Extension startup failed: ${String(error)}\n`);
  process.exit(1);
}
