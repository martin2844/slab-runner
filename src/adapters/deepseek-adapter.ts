import {
  DirectApiAdapter,
  type DirectApiClientFactory,
  type DirectApiRuntimeProfile,
  DIRECT_API_RUNTIME_DEFINITION,
} from "./direct-api-adapter.js";
import type { McpToolClient } from "./mcp-tool-client.js";
import type { RuntimeDefinition } from "../runtime/adapter.js";

export const DEEPSEEK_BASE_URL = "https://api.deepseek.com";

export const DEEPSEEK_RUNTIME_DEFINITION = {
  id: "deepseek",
  displayName: "DeepSeek",
  stability: "experimental",
  authModes: ["api_key"],
  capabilities: { ...DIRECT_API_RUNTIME_DEFINITION.capabilities },
} satisfies RuntimeDefinition;

const DEEPSEEK_RUNTIME_PROFILE: DirectApiRuntimeProfile = {
  definition: DEEPSEEK_RUNTIME_DEFINITION,
  providerName: "DeepSeek",
  authentication: { kind: "deepseek", baseUrl: DEEPSEEK_BASE_URL },
};

export class DeepSeekAdapter extends DirectApiAdapter {
  constructor(
    clientFactory?: DirectApiClientFactory,
    mcpFactory?: () => McpToolClient,
  ) {
    super(clientFactory, mcpFactory, DEEPSEEK_RUNTIME_PROFILE);
  }
}
