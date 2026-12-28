import type { Message } from "./types.ts";
import type { CheckOutcome } from "./checks.ts";
import type { ExcludedPath } from "./workspace/snapshot.ts";

export type SessionStatus =
  | "running"
  | "awaiting_user"
  | "awaiting_approval"
  | "reconciling"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "budget_exhausted";

/** Transitions admises. Un état absent de la liste de départ est terminal. */
export const TRANSITIONS: Record<SessionStatus, readonly SessionStatus[]> = {
  running: [
    "awaiting_user",
    "awaiting_approval",
    "reconciling",
    "succeeded",
    "failed",
    "cancelled",
    "budget_exhausted",
  ],
  /** Conversation : la réponse est donnée, la personne peut poursuivre. */
  awaiting_user: ["running", "cancelled"],
  awaiting_approval: ["running", "failed", "cancelled"],
  reconciling: ["running", "failed", "cancelled"],
  budget_exhausted: ["running", "cancelled"],
  succeeded: [],
  failed: [],
  cancelled: [],
};

export type Permission = "edit" | "check" | "command" | "web" | "mcp" | "remote";

/** Contrat de tâche : fixé par l'utilisateur, jamais réécrit par le modèle ni par une synthèse. */
export interface TaskContract {
  /**
   * `question` : lecture seule, réponse argumentée. `change` : une modification vérifiée est attendue.
   * `chat` : conversation ouverte, où chaque message peut demander l'un ou l'autre.
   */
  kind: "question" | "change" | "chat";
  objective: string;
  constraints: string[];
  /** Effets couverts par le mandat, sans accord au cas par cas. */
  granted: Permission[];
  /** Préfixes de chemins modifiables sans accord supplémentaire. Vide : toute la copie. */
  scope: string[];
  /** Préfixes de chemins dont la modification est toujours refusée. */
  protectedPaths: string[];
  /** Profils exigés sur la révision finale. */
  requiredChecks: string[];
  preserveApi: boolean;
}

export interface Limits {
  maxTurns: number;
  maxToolCalls: number;
  /** Tentatives par génération, la première comprise. */
  maxAttempts: number;
  maxDurationMs: number;
  contextTokens: number;
  outputTokens: number;
  /** Plafond de dépense estimée. Sans effet pour un modèle local (coût nul). */
  maxCostUsd: number;
  /** Appels d'outils réservés aux contrôles finaux. */
  reservedToolCalls: number;
}

export const DEFAULT_LIMITS: Limits = {
  maxTurns: 30,
  maxToolCalls: 60,
  maxAttempts: 3,
  maxDurationMs: 20 * 60_000,
  contextTokens: 32_000,
  outputTokens: 4_000,
  maxCostUsd: 1,
  reservedToolCalls: 4,
};

export interface UsageTotals {
  turns: number;
  toolCalls: number;
  /** Tokens rapportés par le fournisseur. `cachedInput` est déjà compris dans `input`. */
  measured: { input: number; cachedInput: number; output: number };
  /** Projection retenue lorsque le fournisseur n'a rien rapporté. */
  estimated: { input: number; output: number };
  /** Générations dont l'usage réel reste inconnu (interruption). */
  unknownGenerations: number;
  costUsd: number;
  reservedUsd: number;
  activeMs: number;
}

export function emptyUsage(): UsageTotals {
  return {
    turns: 0,
    toolCalls: 0,
    measured: { input: 0, cachedInput: 0, output: 0 },
    estimated: { input: 0, output: 0 },
    unknownGenerations: 0,
    costUsd: 0,
    reservedUsd: 0,
    activeMs: 0,
  };
}

export interface TreeEntry {
  hash: string;
  executable: boolean;
}
/** Arborescence d'une révision : chemin POSIX relatif vers contenu adressé par empreinte. */
export type Tree = Record<string, TreeEntry>;

export interface SessionConfig {
  model: string;
  limits: Limits;
  repoMap: boolean;
  /** Commit de référence figé au démarrage, ou `null` sans commit. */
  head: string | null;
  excluded: ExcludedPath[];
}

export interface Session {
  id: string;
  status: SessionStatus;
  reason: string | null;
  repoPath: string;
  contract: TaskContract;
  config: SessionConfig;
  /** Révision courante du candidat C. La révision 0 est l'instantané B. */
  revision: number;
  usage: UsageTotals;
  createdAt: number;
  updatedAt: number;
}

export type ActionStatus = "requested" | "intent" | "done" | "failed" | "denied" | "cancelled";

export interface ToolOutcome {
  status: "ok" | "error" | "denied" | "cancelled";
  content: string;
  truncated: boolean;
  code?: string;
  /** Références de preuve : empreintes lues, révision produite, contrôle enregistré. */
  evidence?: Record<string, string | number | boolean>;
}

export interface Action {
  id: string;
  sessionId: string;
  turn: number;
  /** Appel du modèle à l'origine de l'action, ou `null` si le moteur l'a décidée. */
  callId: string | null;
  tool: string;
  arguments: unknown;
  /** Révision du candidat observée à la persistance de l'intention. */
  revision: number;
  status: ActionStatus;
  attempt: number;
  outcome: ToolOutcome | null;
}

export interface Evidence {
  id: string;
  sessionId: string;
  revision: number;
  profile: string;
  targets: string[];
  outcome: CheckOutcome;
}

export type ApprovalStatus = "pending" | "granted" | "denied" | "consumed";

export interface Approval {
  id: string;
  sessionId: string;
  /** Empreinte des paramètres exacts. Toute différence matérielle exige un nouvel accord. */
  fingerprint: string;
  description: string;
  status: ApprovalStatus;
  remainingUses: number;
  expiresAt: number;
}

/** Journal en ajout seul. */
export type SessionEvent =
  | { type: "session.created"; model: string; kind: TaskContract["kind"]; files: number; excluded: number }
  | { type: "session.status"; from: SessionStatus; to: SessionStatus; reason: string | null }
  | { type: "session.limits"; limits: Limits }
  | { type: "generation.reserved"; turn: number; attempt: number; inputTokens: number; costUsd: number }
  | {
      type: "generation.completed";
      turn: number;
      finish: string;
      durationMs: number;
      input: number | null;
      cachedInput: number | null;
      output: number | null;
      costUsd: number;
      remoteId: string | null;
      timings: Record<string, number> | null;
    }
  | { type: "generation.failed"; turn: number; attempt: number; code: string; kind: string; message: string }
  | {
      type: "context.built";
      turn: number;
      tokens: number;
      droppedGroups: number;
      staleReads: number;
      duplicates: number;
    }
  | { type: "message.added"; index: number; role: Message["role"] }
  | { type: "policy.decided"; actionId: string; tool: string; decision: string; reason: string }
  | { type: "approval.requested"; approvalId: string; fingerprint: string }
  | { type: "approval.decided"; approvalId: string; decision: "granted" | "denied" }
  | { type: "approval.consumed"; approvalId: string; actionId: string }
  | { type: "action.intent"; actionId: string; tool: string; attempt: number; revision: number }
  | { type: "action.reconciled"; actionId: string; finding: string }
  | {
      type: "action.finished";
      actionId: string;
      status: ActionStatus;
      code: string | null;
      durationMs: number;
    }
  | { type: "revision.created"; revision: number; actionId: string; path: string }
  | { type: "check.recorded"; evidenceId: string; revision: number; profile: string; verdict: string }
  | { type: "original.applied"; actionId: string; files: string[] };

export type StoredEvent = SessionEvent & { seq: number; at: number };
