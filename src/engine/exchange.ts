import { redact } from "../secrets.ts";
import type { Action, Limits } from "../state.ts";
import type { Store } from "../store.ts";
import { ENGINE_PREFIX } from "./prompt.ts";
import type { Message } from "../types.ts";

/** Message écrit par la personne, à distinguer des rappels du moteur qui ont le même rôle. */
export const isRequest = (message: Message): boolean =>
  message.role === "user" && !message.content.startsWith(ENGINE_PREFIX);

/** Position de la dernière demande dans l'historique, ou -1 si l'objectif initial est encore en cours. */
const lastRequest = (store: Store, sessionId: string): number =>
  store.messages(sessionId).findLastIndex(isRequest);

/** Messages échangés depuis la dernière demande de la personne. */
export function currentExchange(store: Store, sessionId: string): Message[] {
  return store.messages(sessionId).slice(lastRequest(store, sessionId) + 1);
}

/** Actions demandées par le modèle depuis la dernière demande de la personne. */
export function currentActions(store: Store, sessionId: string): Action[] {
  const calls = new Set(
    currentExchange(store, sessionId).flatMap((message) =>
      message.role === "assistant" ? (message.toolCalls ?? []).map((call) => call.id) : [],
    ),
  );
  return store.actions(sessionId).filter(({ callId }) => callId !== null && calls.has(callId));
}

/** Vrai si l'accord a été tranché depuis la dernière demande : le modèle ne peut pas y revenir de lui-même. */
export function decidedInExchange(store: Store, sessionId: string, approvalId: string): boolean {
  const index = lastRequest(store, sessionId);
  const events = store.events(sessionId);
  const start = events.find((e) => e.type === "message.added" && e.index === index)?.seq ?? 0;
  return events.some((e) => e.type === "approval.decided" && e.approvalId === approvalId && e.seq > start);
}

/** Ajoute un message de la personne. Tours, appels et durée repartent à chaque message ; la dépense se cumule. */
export function addRequest(store: Store, sessionId: string, text: string, limits: Limits): void {
  const { usage } = store.session(sessionId);
  store.transaction(() => {
    store.addMessage(sessionId, { role: "user", content: redact(text) });
    store.updateLimits(sessionId, {
      ...limits,
      maxTurns: usage.turns + limits.maxTurns,
      maxToolCalls: usage.toolCalls + limits.maxToolCalls,
      maxDurationMs: usage.activeMs + limits.maxDurationMs,
    });
  });
}
