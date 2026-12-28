import { Client, StreamableHTTPClientTransport, type Transport } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { z } from "zod";
import { AgentError, errorMessage } from "../errors.ts";
import { mcpTool } from "../tools/mcp.ts";
import type { Tool } from "../tools/tool.ts";

const CONNECT_TIMEOUT_MS = 30_000;

/** Même forme que dans les autres clients MCP : une commande locale, ou une adresse. */
export const mcpServerSchema = z.union([
  z.strictObject({
    command: z.string().min(1),
    args: z.array(z.string()).default([]),
    env: z.record(z.string(), z.string()).default({}),
  }),
  z.strictObject({ url: z.url(), headers: z.record(z.string(), z.string()).default({}) }),
]);
export type McpServer = z.infer<typeof mcpServerSchema>;

export interface McpConnection {
  tools: Tool[];
  close(): Promise<void>;
}

/** Se connecte à un serveur et présente ses outils. */
export async function connectMcp(
  name: string,
  server: McpServer,
  signal: AbortSignal,
): Promise<McpConnection> {
  const client = new Client({ name: "devagent", version: "1" });
  try {
    await client.connect(transportTo(server), { signal, timeout: CONNECT_TIMEOUT_MS });
    const { tools } = await client.listTools(undefined, { signal, timeout: CONNECT_TIMEOUT_MS });
    return { tools: tools.map((tool) => mcpTool(name, client, tool)), close: () => client.close() };
  } catch (error) {
    await client.close().catch(() => undefined);
    throw new AgentError("mcp_unavailable", `serveur MCP ${name} : ${errorMessage(error)}`);
  }
}

function transportTo(server: McpServer): Transport {
  if ("url" in server) {
    return new StreamableHTTPClientTransport(new URL(server.url), {
      requestInit: { headers: expandAll(server.headers) },
      redirectPolicy: "same-origin",
    });
  }
  const { command, args, env } = server;
  // Le serveur ne reçoit que l'environnement de base et les variables déclarées pour lui.
  return new StdioClientTransport({
    command,
    args,
    env: { ...getDefaultEnvironment(), ...expandAll(env) },
    stderr: "ignore",
  });
}

const expandAll = (values: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.entries(values).map(([key, value]) => [key, expand(value)]));

/** Remplace `${NOM}` par la variable d'environnement : un jeton n'a pas à figurer dans la configuration. */
function expand(value: string): string {
  return value.replace(/\$\{(\w+)\}/g, (_, name: string) => {
    const found = process.env[name];
    if (found === undefined) throw new AgentError("usage", `variable d'environnement absente : ${name}`);
    return found;
  });
}
