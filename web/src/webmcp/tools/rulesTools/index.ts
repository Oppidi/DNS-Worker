/**
 * @file index.ts
 * @description Barrel composer for the Phase 2 `rules` WebMCP tool group.
 */

import type { AppToolDefinition } from "../../types";
import { createAddRulesBulkTool, createAddRuleTool } from "./createTools";
import { createDeleteRulesTool, createToggleRulesBulkTool, createUpdateRuleTool } from "./mutateTools";
import { createListRulesTool } from "./readTools";
import type { RulesToolDeps } from "./types";

export type { RulesToolDeps };

/**
 * Creates the Phase 2 `rules` WebMCP tool group.
 */
export function createRulesWebMcpTools(deps: RulesToolDeps): AppToolDefinition[] {
  return [
    createListRulesTool(deps),
    createAddRuleTool(deps),
    createAddRulesBulkTool(deps),
    createUpdateRuleTool(deps),
    createToggleRulesBulkTool(deps),
    createDeleteRulesTool(deps),
  ] as AppToolDefinition[];
}
