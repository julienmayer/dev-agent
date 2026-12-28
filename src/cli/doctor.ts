import { execFileSync } from "node:child_process";
import { errorMessage } from "../errors.ts";
import { connectMcp } from "../extensions/mcp.ts";
import { DockerSandbox } from "../sandbox/docker.ts";
import { skillsOf } from "./extensions.ts";
import { homeDirectory, profilesOf, type Config } from "./config.ts";

export interface Diagnosis {
  name: string;
  ok: boolean;
  required: boolean;
  detail: string;
}

function version(command: string, args: string[]): Pick<Diagnosis, "ok" | "detail"> {
  try {
    return {
      ok: true,
      detail: execFileSync(command, args, { encoding: "utf8", stdio: "pipe" }).split("\n", 1)[0]!,
    };
  } catch {
    return { ok: false, detail: `${command} est introuvable` };
  }
}

/** État réel de l'environnement. Aucun téléchargement ni aucune installation. */
export async function runDoctor(config: Config, signal: AbortSignal): Promise<Diagnosis[]> {
  const hasKey = Boolean(process.env["OPENAI_API_KEY"]);
  return [
    { name: "Node.js", ok: true, required: true, detail: process.version },
    { name: "Git", required: true, ...version("git", ["--version"]) },
    { name: "ripgrep", required: true, ...version("rg", ["--version"]) },
    ...(await isolationOf(config)),
    { name: "Ollama", required: false, ...(await ollamaModels(signal)) },
    {
      name: "OPENAI_API_KEY",
      required: false,
      ok: hasKey,
      detail: hasKey ? "présente" : "absente, modèle distant inutilisable",
    },
    ...(await mcpDiagnoses(config, signal)),
    skillsDiagnosis(config),
    { name: "état local", ok: true, required: true, detail: homeDirectory() },
  ];
}

/** Un diagnostic par profil de contrôle, puisque chacun a sa propre image. */
async function isolationOf(config: Config): Promise<Diagnosis[]> {
  const sandbox = new DockerSandbox();
  try {
    return await Promise.all(
      Object.entries(profilesOf(config)).map(async ([name, { image }]) => {
        const reason = await sandbox.unavailableReason(image);
        const detail = reason
          ? `${reason}. Préparer : docker pull ${image}`
          : "Docker actif, seccomp actif, image présente";
        return { name: `isolation du profil ${name}`, ok: !reason, required: true, detail };
      }),
    );
  } finally {
    sandbox.close();
  }
}

function mcpDiagnoses({ mcpServers }: Config, signal: AbortSignal): Promise<Diagnosis[]> {
  return Promise.all(
    Object.entries(mcpServers).map(async ([name, server]) => {
      const common = { name: `serveur MCP ${name}`, required: false };
      try {
        const { tools, close } = await connectMcp(name, server, signal);
        await close();
        return { ...common, ok: true, detail: `${tools.length} outil(s)` };
      } catch (error) {
        return { ...common, ok: false, detail: errorMessage(error) };
      }
    }),
  );
}

function skillsDiagnosis(config: Config): Diagnosis {
  const problems: string[] = [];
  const names = skillsOf(config, (problem) => problems.push(problem)).map(({ name }) => name);
  const detail = [names.join(", ") || "aucune", ...problems].join(" ; ");
  return { name: "compétences", ok: problems.length === 0, required: false, detail };
}

async function ollamaModels(signal: AbortSignal): Promise<Pick<Diagnosis, "ok" | "detail">> {
  const url = process.env["DEVAGENT_OLLAMA_URL"] ?? "http://127.0.0.1:11434";
  try {
    const response = await fetch(`${url}/api/tags`, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
    });
    const { models } = (await response.json()) as { models: { name: string }[] };
    return { ok: true, detail: `modèles : ${models.map((m) => m.name).join(", ") || "aucun"}` };
  } catch {
    return { ok: false, detail: `injoignable sur ${url}` };
  }
}
