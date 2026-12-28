import type { CallToolResult, Client, Tool as RemoteTool } from "@modelcontextprotocol/client";
import { z } from "zod";
import { AgentError, errorMessage } from "../errors.ts";
import { failure, ok, type Tool, type ToolRun } from "./tool.ts";

const CALL_TIMEOUT_MS = 120_000;
const MAX_NAME_CHARS = 64;
const MAX_DESCRIPTION_CHARS = 1_000;

export const MCP_PREFIX = "mcp__";

const argumentsSchema = z.record(z.string(), z.unknown());

/** Présente un outil d'un serveur MCP comme un outil du moteur, soumis à la même politique. */
export function mcpTool(server: string, client: Client, remote: RemoteTool): Tool {
  const { name, description = "", inputSchema } = remote;
  return {
    permission: "mcp",
    definition: {
      name: `${MCP_PREFIX}${server}__${name}`.replace(/[^\w-]/g, "_").slice(0, MAX_NAME_CHARS),
      description: description.slice(0, MAX_DESCRIPTION_CHARS),
      parameters: inputSchema,
    },
    plan(args) {
      const values = argumentsSchema.parse(args);
      return {
        effect: { kind: "mcp", server, tool: name, arguments: values },
        once: true,
        run: async ({ signal }) => describeResult(await call(client, name, values, signal)),
      };
    },
  };
}

async function call(
  client: Client,
  name: string,
  values: Record<string, unknown>,
  signal: AbortSignal,
): Promise<CallToolResult> {
  try {
    return await client.callTool({ name, arguments: values }, { signal, timeout: CALL_TIMEOUT_MS });
  } catch (error) {
    throw new AgentError(
      "mcp_failed",
      `${errorMessage(error)}. L'appel a pu avoir un effet : le vérifier avant de recommencer`,
    );
  }
}

function describeResult({ content, structuredContent, isError }: CallToolResult): ToolRun {
  const structured = structuredContent === undefined ? "" : JSON.stringify(structuredContent);
  const text = content.map(describeBlock).join("\n") || structured || "(aucun contenu)";
  return isError ? { outcome: failure("mcp_tool_error", ok(text).outcome.content) } : ok(text);
}

function describeBlock(block: CallToolResult["content"][number]): string {
  switch (block.type) {
    case "text":
      return block.text;
    case "resource":
      return "text" in block.resource ? block.resource.text : `[ressource binaire : ${block.resource.uri}]`;
    case "resource_link":
      return `[ressource : ${block.uri}]`;
    default:
      return `[contenu ${block.type} non pris en charge]`;
  }
}
