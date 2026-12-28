import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { BUILTIN_PROFILES, checkProfileSchema, imageSchema, type CheckProfiles } from "../checks.ts";
import { mcpServerSchema } from "../extensions/mcp.ts";
import { AgentError } from "../errors.ts";
import { FREE, type ModelAdapter } from "../models/adapter.ts";
import { OllamaModel } from "../models/ollama.ts";
import { OpenAIModel } from "../models/openai.ts";
import { DEFAULT_LIMITS, type Limits } from "../state.ts";

const positive = z.number().positive();
const limitsSchema = z.strictObject({
  maxTurns: positive.int(),
  maxToolCalls: positive.int(),
  maxAttempts: positive.int().max(10),
  maxDurationMs: positive.int(),
  contextTokens: positive.int().min(2_000),
  outputTokens: positive.int(),
  maxCostUsd: z.number().nonnegative(),
  reservedToolCalls: z.number().int().nonnegative(),
});

const configSchema = z.strictObject({
  model: z.string().optional(),
  limits: limitsSchema.partial().default({}),
  /** Image des commandes libres : y préparer compilateurs et dépendances du projet. */
  commandImage: imageSchema.optional(),
  /** Instance SearXNG, adresse de recherche comprise : http://127.0.0.1:8888/search */
  webSearchUrl: z.url({ protocol: /^https?$/ }).optional(),
  mcpServers: z.record(z.string().regex(/^[\w-]{1,32}$/), mcpServerSchema).default({}),
  /** Dossiers de compétences, en plus de `$DEVAGENT_HOME/skills`. */
  skillDirectories: z.array(z.string()).default([]),
  profiles: z.record(z.string().regex(/^[a-z][a-z0-9_-]*$/), checkProfileSchema).default({}),
  /** Dollars par million de tokens, par identifiant `openai:modèle`. */
  pricing: z
    .record(
      z.string(),
      z.strictObject({
        input: z.number().nonnegative(),
        cachedInput: z.number().nonnegative(),
        output: z.number().nonnegative(),
      }),
    )
    .default({}),
});
export type Config = z.infer<typeof configSchema>;

export function homeDirectory(): string {
  return (
    process.env["DEVAGENT_HOME"] ??
    join(process.env["XDG_STATE_HOME"] ?? join(homedir(), ".local", "state"), "devagent")
  );
}

/** Configuration de l'utilisateur. Celle du dépôt cible n'est jamais lue : elle n'est pas de confiance. */
export function loadConfig(path = join(homeDirectory(), "config.json"), required = false): Config {
  if (!existsSync(path)) {
    if (required) throw new AgentError("usage", `configuration introuvable : ${path}`);
    return configSchema.parse({});
  }
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new AgentError("usage", `configuration illisible : ${path}`, "permanent", { cause: error });
  }
  const parsed = configSchema.safeParse(value);
  if (!parsed.success) {
    throw new AgentError("usage", `configuration invalide (${path}) :\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

export const profilesOf = (config: Config): CheckProfiles => ({ ...BUILTIN_PROFILES, ...config.profiles });

export function resolveLimits(config: Config, overrides: Partial<Limits>): Limits {
  const parsed = limitsSchema.safeParse({ ...DEFAULT_LIMITS, ...config.limits, ...overrides });
  if (!parsed.success) throw new AgentError("usage", `limites invalides :\n${z.prettifyError(parsed.error)}`);
  const { contextTokens, outputTokens, maxToolCalls, reservedToolCalls } = parsed.data;
  if (outputTokens >= contextTokens / 2) {
    throw new AgentError("usage", "la sortie doit rester inférieure à la moitié du contexte");
  }
  if (reservedToolCalls >= maxToolCalls) {
    throw new AgentError("usage", "la part réservée doit rester inférieure au plafond d'appels");
  }
  return parsed.data;
}

/** Port par défaut de vLLM. llama.cpp écoute plutôt sur 8080, LM Studio sur 1234. */
const DEFAULT_LOCAL_URL = "http://127.0.0.1:8000/v1";

/** Construit l'adaptateur choisi. Aucun repli automatique d'un modèle vers un autre. */
export function createModel(id: string, limits: Limits, config: Config): ModelAdapter {
  const [provider, ...rest] = id.split(":");
  const model = rest.join(":");
  if (!model) {
    throw new AgentError(
      "usage",
      `modèle attendu sous la forme ollama:NOM, local:NOM ou openai:NOM, reçu : ${id}`,
    );
  }
  switch (provider) {
    case "ollama":
      return ollamaModel(model, limits);
    case "local":
      return localModel(model);
    case "openai":
      return openaiModel(model, config);
    default:
      throw new AgentError("usage", `fournisseur inconnu : ${provider}`);
  }
}

function ollamaModel(model: string, { contextTokens }: Limits): ModelAdapter {
  const baseURL = process.env["DEVAGENT_OLLAMA_URL"];
  return new OllamaModel({ model, contextTokens, ...(baseURL && { baseURL }) });
}

/** Un serveur local n'attend ni clé ni paiement. */
function localModel(model: string): ModelAdapter {
  const baseURL = process.env["DEVAGENT_LOCAL_URL"] ?? DEFAULT_LOCAL_URL;
  return new OpenAIModel({ provider: "local", model, apiKey: "local", pricing: FREE, baseURL });
}

function openaiModel(model: string, config: Config): ModelAdapter {
  const id = `openai:${model}`;
  const apiKey = process.env["OPENAI_API_KEY"];
  if (!apiKey) throw new AgentError("usage", "la variable OPENAI_API_KEY est absente");
  const pricing = config.pricing[id];
  if (!pricing) {
    throw new AgentError(
      "usage",
      `prix inconnu pour ${id} : le déclarer dans "pricing" pour que le plafond de dépense soit applicable`,
    );
  }
  const baseURL = process.env["DEVAGENT_OPENAI_URL"];
  return new OpenAIModel({ model, apiKey, pricing, ...(baseURL && { baseURL }) });
}
