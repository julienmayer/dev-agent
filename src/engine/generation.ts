import { setTimeout as delay } from "node:timers/promises";
import { errorMessage } from "../errors.ts";
import {
  costOf,
  ModelError,
  type Generation,
  type ModelAdapter,
  type ModelInfo,
  type ModelUsage,
  type ToolDefinition,
} from "../models/adapter.ts";
import type { Message } from "../types.ts";
import { redact } from "../secrets.ts";
import type { UsageTotals } from "../state.ts";
import { BudgetExhausted, type Runtime } from "./runtime.ts";

export interface GenerationInput {
  adapter: ModelAdapter;
  info: ModelInfo;
  messages: readonly Message[];
  tools: readonly ToolDefinition[];
  /** Tokens d'entrée projetés, outils compris. */
  inputTokens: number;
}

const BASE_DELAY_MS = 500;
const MAX_DELAY_MS = 30_000;

/** Délai exponentiel avec aléa, ou délai demandé par le fournisseur s'il est plus long. */
export function backoff(attempt: number, retryAfterMs = 0, random = Math.random()): number {
  const exponential = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (attempt - 1));
  return Math.min(MAX_DELAY_MS, Math.max(retryAfterMs, exponential * (0.5 + random / 2)));
}

/** Une génération avec réservation du coût. Le moteur est seul responsable des relances. */
export async function generate(runtime: Runtime, input: GenerationInput): Promise<Generation> {
  const turn = runtime.session.usage.turns + 1;
  for (let attempt = 1; ; attempt++) {
    runtime.signal.throwIfAborted();
    try {
      return await attemptGeneration(runtime, input, turn, attempt);
    } catch (error) {
      if (!(error instanceof ModelError) || !mayRetry(runtime, error, attempt)) throw error;
      await pauseBeforeRetry(runtime, error, attempt);
    }
  }
}

/** Un seul essai : coût réservé avant, puis réglé ou libéré selon l'issue. */
async function attemptGeneration(
  runtime: Runtime,
  input: GenerationInput,
  turn: number,
  attempt: number,
): Promise<Generation> {
  const reserved = reserve(runtime, input, turn, attempt);
  const started = performance.now();
  let generation: Generation;
  try {
    generation = await callModel(runtime, input, turn);
  } catch (error) {
    const failure = asModelError(error);
    release(runtime, input.inputTokens, failure, reserved, turn, attempt);
    throw failure;
  }
  settle(runtime, input, generation, reserved, turn, Math.round(performance.now() - started));
  return generation;
}

function callModel(
  runtime: Runtime,
  { adapter, messages, tools }: GenerationInput,
  turn: number,
): Promise<Generation> {
  return runtime.timed((signal) =>
    adapter.generate({
      messages,
      tools,
      maxOutputTokens: runtime.session.config.limits.outputTokens,
      callIdPrefix: `t${turn}`,
      signal,
      onText: (delta) => runtime.deps.onText?.(delta),
    }),
  );
}

function mayRetry(runtime: Runtime, failure: ModelError, attempt: number): boolean {
  return !runtime.signal.aborted && failure.retryable && attempt < runtime.session.config.limits.maxAttempts;
}

async function pauseBeforeRetry(runtime: Runtime, failure: ModelError, attempt: number): Promise<void> {
  const wait = backoff(attempt, failure.retryAfterMs);
  runtime.notice(`modèle indisponible (${failure.code}), nouvelle tentative dans ${Math.round(wait)} ms`);
  await (runtime.deps.sleep ?? sleep)(wait, runtime.signal);
}

const sleep = (ms: number, signal: AbortSignal): Promise<void> => delay(ms, undefined, { signal });

function asModelError(error: unknown): ModelError {
  if (error instanceof ModelError) return error;
  return new ModelError("model_failure", errorMessage(error), {
    retryable: false,
    usageUnknown: true,
    cause: error,
  });
}

function reserve(
  runtime: Runtime,
  { info, inputTokens }: GenerationInput,
  turn: number,
  attempt: number,
): number {
  runtime.remainingMs();
  const { usage, config } = runtime.session;
  const costUsd = costOf(info.pricing, {
    input: inputTokens,
    cachedInput: 0,
    output: config.limits.outputTokens,
  });
  if (costUsd > 0 && usage.costUsd + usage.reservedUsd + costUsd > config.limits.maxCostUsd) {
    throw new BudgetExhausted(
      `dépense estimée : la génération suivante dépasserait ${config.limits.maxCostUsd} $`,
    );
  }
  runtime.store.transaction(() => {
    runtime.store.updateUsage(runtime.sessionId, (u) => void (u.reservedUsd += costUsd));
    runtime.store.append(runtime.sessionId, {
      type: "generation.reserved",
      turn,
      attempt,
      inputTokens,
      costUsd,
    });
  });
  return costUsd;
}

function settle(
  runtime: Runtime,
  { info, inputTokens }: GenerationInput,
  generation: Generation,
  reserved: number,
  turn: number,
  durationMs: number,
): void {
  const { store, sessionId } = runtime;
  const { usage: measured, finish, remoteId, timings } = generation;
  const costUsd = measured ? costOf(info.pricing, measured) : reserved;
  store.transaction(() => {
    store.updateUsage(sessionId, (total) => {
      total.turns++;
      total.reservedUsd = Math.max(0, total.reservedUsd - reserved);
      total.costUsd += costUsd;
      addTokens(total, measured, inputTokens, generation.text);
    });
    const { input = null, cachedInput = null, output = null } = measured ?? {};
    store.append(sessionId, {
      type: "generation.completed",
      turn,
      finish,
      durationMs,
      input,
      cachedInput,
      output,
      costUsd,
      remoteId,
      timings,
    });
  });
}

/** Sans mesure du fournisseur, l'usage est estimé et compté à part. */
function addTokens(
  total: UsageTotals,
  measured: ModelUsage | null,
  projectedInput: number,
  text: string,
): void {
  if (measured) {
    total.measured.input += measured.input;
    total.measured.cachedInput += measured.cachedInput;
    total.measured.output += measured.output;
  } else {
    total.estimated.input += projectedInput;
    total.estimated.output += Math.ceil(text.length / 3);
  }
}

/** Une génération interrompue garde sa réservation comme dépense : le fournisseur a pu la facturer. */
function release(
  runtime: Runtime,
  inputTokens: number,
  failure: ModelError,
  reserved: number,
  turn: number,
  attempt: number,
): void {
  runtime.store.transaction(() => {
    runtime.store.updateUsage(runtime.sessionId, (u) => {
      u.reservedUsd = Math.max(0, u.reservedUsd - reserved);
      if (!failure.usageUnknown) return;
      u.unknownGenerations++;
      u.estimated.input += inputTokens;
      u.costUsd += reserved;
    });
    runtime.store.append(runtime.sessionId, {
      type: "generation.failed",
      turn,
      attempt,
      code: failure.code,
      kind: failure.retryable ? "transient" : "permanent",
      message: redact(failure.message).slice(0, 500),
    });
  });
}

/** Après un arrêt brutal, une réservation orpheline devient une dépense d'usage inconnu. */
export function settleOrphanReservation(runtime: Runtime): void {
  const events = runtime.store.events(runtime.sessionId).filter((e) => e.type.startsWith("generation."));
  const last = events.at(-1);
  if (last?.type !== "generation.reserved") return;
  const failure = new ModelError("interrupted", "processus interrompu pendant la génération", {
    retryable: true,
    usageUnknown: true,
  });
  release(runtime, last.inputTokens, failure, last.costUsd, last.turn, last.attempt);
}
