import { join } from "node:path";
import { connectMcp, type McpConnection } from "../extensions/mcp.ts";
import { findSkills, type Skill } from "../extensions/skills.ts";
import { errorMessage } from "../errors.ts";
import { useSkill } from "../tools/skill.ts";
import type { Tool } from "../tools/tool.ts";
import { webFetch, webSearch } from "../tools/web.ts";
import { homeDirectory, type Config } from "./config.ts";

export interface Extensions {
  tools: Tool[];
  skills: Skill[];
  close(): Promise<void>;
}

/** Outils ajoutés par la configuration de la personne. Ceux que déclare un dépôt ne sont jamais chargés. */
export async function openExtensions(
  config: Config,
  signal: AbortSignal,
  onNotice: (notice: string) => void,
): Promise<Extensions> {
  const skills = skillsOf(config, onNotice);
  const connections = await connectAll(config, signal, onNotice);
  return {
    skills,
    tools: [
      webFetch(),
      ...(config.webSearchUrl ? [webSearch(config.webSearchUrl)] : []),
      ...connections.flatMap(({ tools }) => tools),
      ...(skills.length > 0 ? [useSkill(skills)] : []),
    ],
    close: async () => void (await Promise.allSettled(connections.map((connection) => connection.close()))),
  };
}

export const skillsOf = (config: Config, onProblem: (problem: string) => void): Skill[] =>
  findSkills([join(homeDirectory(), "skills"), ...config.skillDirectories], onProblem);

/** Un serveur en panne est signalé sans empêcher de travailler avec les autres. */
async function connectAll(
  { mcpServers }: Config,
  signal: AbortSignal,
  onNotice: (notice: string) => void,
): Promise<McpConnection[]> {
  const attempts = await Promise.all(
    Object.entries(mcpServers).map(([name, server]) =>
      connectMcp(name, server, signal).catch((error: unknown) => onNotice(errorMessage(error))),
    ),
  );
  return attempts.filter((connection) => connection !== undefined);
}
