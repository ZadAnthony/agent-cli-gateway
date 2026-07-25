import type { Tool } from "@modelcontextprotocol/sdk/types.js";

import type { CapabilityRegistry } from "./registry.js";
import { jobTools } from "../tools/jobTools.js";
import { providerTools } from "../tools/providerTools.js";
import { projectRequestTool, requestToolDefinitions, requestTools } from "../tools/requestTools.js";

export { capabilityDescriptors } from "./registry.js";

export function buildToolDefinitions(registry: CapabilityRegistry): Tool[] {
  const registered = new Set(registry.registeredOperations());
  const toolsByName = new Map(requestTools.map(tool => [tool.name, tool]));
  const filteredRequestTools = requestToolDefinitions
    .filter(definition => registered.has(definition.operationId))
    .map(definition => toolsByName.get(definition.name))
    .filter((tool): tool is Tool => Boolean(tool))
    .map(tool => projectRequestTool(tool, registered));

  return [...providerTools, ...filteredRequestTools, ...jobTools];
}
