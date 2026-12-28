import { z } from "zod";
import type { Candidate } from "../candidate.ts";
import type { CheckProfiles } from "../checks.ts";
import type { ToolDefinition } from "../models/adapter.ts";
import type { Effect } from "../policy.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import type { Permission, Session, ToolOutcome } from "../state.ts";
import type { Store } from "../store.ts";
import { truncateBytes } from "../util.ts";

export interface ToolContext {
  store: Store;
  session: Session;
  candidate: Candidate;
  sandbox: Sandbox;
  profiles: CheckProfiles;
  /** Image des commandes libres. */
  commandImage: string;
}

export interface ToolRun {
  outcome: ToolOutcome;
  /** Écritures d'état à enregistrer dans la même transaction que le reçu. */
  commit?: () => void;
}

/** Résultat de la résolution des cibles : l'effet exact, puis son exécution. Planifier n'a aucun effet. */
export interface ToolPlan {
  effect: Effect;
  /** État réel déjà conforme à l'effet visé : seul le reçu reste à enregistrer. */
  alreadyDone?: ToolRun;
  /** Effet extérieur impossible à observer : après une coupure, l'action n'est pas relancée d'office. */
  once?: boolean;
  run(input: { actionId: string; attempt: number; signal: AbortSignal }): Promise<ToolRun> | ToolRun;
}

export interface Tool {
  /** Droit qui rend l'outil disponible hors d'une conversation. Absent : toujours proposé. */
  permission?: Permission;
  definition: ToolDefinition;
  plan(args: unknown, context: ToolContext): ToolPlan;
}

/** Associe un schéma Zod à un outil : le même schéma décrit l'outil au modèle et valide ses arguments. */
export function defineTool<S extends z.ZodType>(spec: {
  name: string;
  permission?: Permission;
  description: string;
  schema: S;
  plan(args: z.infer<S>, context: ToolContext): ToolPlan;
}): Tool {
  const { $schema: _dialect, ...parameters } = z.toJSONSchema(spec.schema, { io: "input" }) as Record<
    string,
    unknown
  >;
  return {
    ...(spec.permission && { permission: spec.permission }),
    definition: { name: spec.name, description: spec.description, parameters },
    plan: (args, context) => spec.plan(spec.schema.parse(args), context),
  };
}

/** Nom déterministe : la reprise retrouve le conteneur d'une action interrompue. */
export const containerName = (actionId: string): string => `devagent-${actionId}`;

const MAX_TOOL_OUTPUT_BYTES = 24 * 1024;

export function ok(
  content: string,
  evidence: NonNullable<ToolOutcome["evidence"]> = {},
  truncated = false,
): ToolRun {
  const bounded = truncateBytes(content, MAX_TOOL_OUTPUT_BYTES);
  return {
    outcome: {
      status: "ok",
      content: bounded.truncated
        ? `${bounded.text}\n[tronqué à ${MAX_TOOL_OUTPUT_BYTES} octets : réduire la demande]`
        : bounded.text,
      truncated: truncated || bounded.truncated,
      evidence,
    },
  };
}

export function failure(
  code: string,
  content: string,
  status: "error" | "denied" | "cancelled" = "error",
): ToolOutcome {
  return { status, code, content, truncated: false };
}

/** Version courte montrée au modèle : préfixe de l'empreinte SHA-256 du fichier entier. */
export const VERSION_LENGTH = 12;
export const versionOf = (hash: string): string => hash.slice(0, VERSION_LENGTH);
