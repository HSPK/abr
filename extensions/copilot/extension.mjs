import { readExtensionConfig, startBridge } from "./runtime.mjs";
import { hostClose } from "./host-lifecycle.mjs";
import { createSpaceTools } from "./space-tools.mjs";
import { createFocusTools } from "./focus-tools.mjs";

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
  const spaceTools = createSpaceTools();
  const focusTools = createFocusTools();
  const session = await joinSession({ tools: [...spaceTools.tools, ...focusTools.tools] });
  const bridge = await startBridge({ session, spaceTools, focusTools, closeHost: hostClose() });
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
