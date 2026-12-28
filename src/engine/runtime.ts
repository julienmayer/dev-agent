import type { Candidate } from "../candidate.ts";
import type { CheckProfiles } from "../checks.ts";
import type { Sandbox } from "../sandbox/sandbox.ts";
import type { Approval, Session } from "../state.ts";
import type { Store } from "../store.ts";
import type { Skill } from "../extensions/skills.ts";
import type { Tool } from "../tools/tool.ts";

/** Points de coupure observables, utilisés par les tests de reprise. */
export type Checkpoint = "before_intent" | "after_intent" | "after_effect" | "after_receipt";

export type ApprovalAnswer = "granted" | "denied" | "suspended";

/** Décision humaine. `suspended` laisse la demande ouverte : une absence d'accord ne vaut jamais acceptation. */
export type Approver = (approval: Approval) => Promise<ApprovalAnswer>;

export interface EngineDependencies {
  store: Store;
  sandbox: Sandbox;
  profiles: CheckProfiles;
  /** Image des commandes libres, celle du profil de test par défaut. */
  commandImage?: string;
  /** Outils ajoutés par la personne : web, serveurs MCP, compétences. */
  extensions?: readonly Tool[];
  skills?: readonly Skill[];
  approver: Approver;
  onText?: (delta: string) => void;
  onNotice?: (notice: string) => void;
  checkpoint?: (point: Checkpoint, tool: string) => void;
  /** Attente entre deux tentatives, remplaçable dans les tests. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

/** La session attend une décision humaine. */
export class Suspended extends Error {
  override name = "Suspended";
}

export class BudgetExhausted extends Error {
  override name = "BudgetExhausted";
}

/** État partagé par les étapes d'une session pilotée. */
export class Runtime {
  readonly deps: EngineDependencies;
  readonly sessionId: string;
  readonly candidate: Candidate;
  readonly signal: AbortSignal;

  constructor(deps: EngineDependencies, candidate: Candidate, signal: AbortSignal) {
    this.deps = deps;
    this.sessionId = candidate.sessionId;
    this.candidate = candidate;
    this.signal = signal;
  }

  get store(): Store {
    return this.deps.store;
  }

  get session(): Session {
    return this.store.session(this.sessionId);
  }

  checkpoint(point: Checkpoint, tool: string): void {
    this.deps.checkpoint?.(point, tool);
  }

  notice(text: string): void {
    this.deps.onNotice?.(text);
  }

  /** Durée active restante. Lève `BudgetExhausted` s'il n'en reste plus. */
  remainingMs(): number {
    const { usage, config } = this.session;
    const remaining = config.limits.maxDurationMs - usage.activeMs;
    if (remaining <= 0) throw new BudgetExhausted("durée maximale atteinte");
    return remaining;
  }

  /** Borne une opération par la durée restante. Le temps d'attente humaine n'est jamais décompté. */
  async timed<T>(work: (signal: AbortSignal) => Promise<T> | T): Promise<T> {
    const remaining = this.remainingMs();
    const started = performance.now();
    try {
      return await work(AbortSignal.any([this.signal, AbortSignal.timeout(remaining)]));
    } finally {
      const elapsed = Math.round(performance.now() - started);
      this.store.updateUsage(this.sessionId, (u) => void (u.activeMs += elapsed));
    }
  }
}
