import type { Message, ToolCall } from "../types.ts";

export interface ToolDefinition {
  name: string;
  description: string;
  /** Schéma JSON des arguments. */
  parameters: Record<string, unknown>;
}

export interface GenerateRequest {
  messages: readonly Message[];
  tools: readonly ToolDefinition[];
  maxOutputTokens: number;
  /** Préfixe unique par tour, pour les fournisseurs sans identifiant d'appel stable. */
  callIdPrefix: string;
  signal: AbortSignal;
  /** Texte provisoire, à afficher sans jamais le traiter comme une conclusion. */
  onText(delta: string): void;
}

export interface ModelUsage {
  /** Total d'entrée, tokens en cache compris. */
  input: number;
  cachedInput: number;
  output: number;
}

/** Issue terminale unique d'une génération menée à son terme. Une interruption lève `ModelError`. */
export interface Generation {
  /** Seul `complete` autorise l'exécution des appels. */
  finish: "complete" | "length" | "filtered";
  text: string;
  toolCalls: ToolCall[];
  usage: ModelUsage | null;
  remoteId: string | null;
  timings: Record<string, number> | null;
}

export interface ModelInfo {
  /** Forme `fournisseur:modèle`. */
  id: string;
  location: "local" | "remote";
  endpoint: string;
  /** Fenêtre maximale connue, ou `null`. */
  contextTokens: number | null;
  pricing: Pricing;
}

/** Prix en dollars par million de tokens. */
export interface Pricing {
  input: number;
  cachedInput: number;
  output: number;
}

export const FREE: Pricing = { input: 0, cachedInput: 0, output: 0 };

export function costOf(pricing: Pricing, usage: ModelUsage): number {
  const uncached = usage.input - usage.cachedInput;
  return (
    (uncached * pricing.input + usage.cachedInput * pricing.cachedInput + usage.output * pricing.output) /
    1_000_000
  );
}

export interface ModelAdapter {
  /** Vérifie les capacités réelles du modèle et échoue si l'une d'elles manque. */
  describe(signal: AbortSignal): Promise<ModelInfo>;
  generate(request: GenerateRequest): Promise<Generation>;
}

export class ModelError extends Error {
  override name = "ModelError";
  readonly code: string;
  readonly retryable: boolean;
  /** Vrai si le fournisseur a pu facturer des tokens avant l'interruption. */
  readonly usageUnknown: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(
    code: string,
    message: string,
    options: { retryable: boolean; usageUnknown: boolean; retryAfterMs?: number; cause?: unknown },
  ) {
    super(message, { cause: options.cause });
    this.code = code;
    this.retryable = options.retryable;
    this.usageUnknown = options.usageUnknown;
    this.retryAfterMs = options.retryAfterMs;
  }
}
