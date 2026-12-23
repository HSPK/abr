import { readExtensionConfig, startBridge } from "./runtime.mjs";
import { hostClose } from "./host-lifecycle.mjs";

async function hostSdk() {
  try {
    return await import("@microsoft/copilot-sdk/extension");
  } catch (error) {
    if (error?.code !== "ERR_MODULE_NOT_FOUND" ||
        !error.message.startsWith("Cannot find package '@microsoft/copilot-sdk' ")) throw error;
    return import("@github/copilot-sdk/extension");
  }
}

try {
  await readExtensionConfig();
  const { joinSession } = await hostSdk();
  const session = await joinSession();
  const bridge = await startBridge({ session, closeHost: hostClose() });
  const shutdown = () => {
    void bridge.stop().then(() => process.exit(0)).catch((error) => {
      process.stderr.write(`[erga] Shutdown failed: ${String(error)}\n`);
      process.exit(1);
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
} catch (error) {
  process.stderr.write(`[erga] Extension startup failed: ${String(error)}\n`);
  process.exit(1);
}
