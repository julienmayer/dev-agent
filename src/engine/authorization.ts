import { decide, describeEffect, effectFingerprint, type Effect } from "../policy.ts";
import { redact } from "../secrets.ts";
import type { Action, Approval } from "../state.ts";
import { decidedInExchange } from "./exchange.ts";
import { Suspended, type Runtime } from "./runtime.ts";

const APPROVAL_TTL_MS = 24 * 60 * 60_000;

/** Applique la politique, puis demande un accord si elle l'exige. */
export async function authorize(
  runtime: Runtime,
  action: Action,
  effect: Effect,
): Promise<string | undefined> {
  const { decision, reason } = decide(runtime.session.contract, effect);
  runtime.store.append(runtime.sessionId, {
    type: "policy.decided",
    actionId: action.id,
    tool: action.tool,
    decision,
    reason,
  });
  switch (decision) {
    case "allow":
      return undefined;
    case "deny":
      return reason;
    case "ask":
      return requireApproval(runtime, action, effect, reason);
  }
}

async function requireApproval(
  runtime: Runtime,
  action: Action,
  effect: Effect,
  reason: string,
): Promise<string | undefined> {
  const { store, sessionId } = runtime;
  const fingerprint = effectFingerprint(sessionId, effect);
  if (store.consumeApproval(sessionId, fingerprint, action.id)) return undefined;

  const previous = store.approvals(sessionId).findLast((approval) => approval.fingerprint === fingerprint);
  // Le modèle ne peut pas insister. Une nouvelle demande de la personne, elle, repose la question.
  const refused = previous?.status === "denied" && decidedInExchange(store, sessionId, previous.id);
  if (refused && action.callId !== null) {
    return "cette action a déjà été refusée par l'utilisateur";
  }

  const approval = isStillOpen(previous)
    ? previous
    : store.requestApproval(
        sessionId,
        fingerprint,
        redact(`${reason}\n${describeEffect(effect)}`),
        APPROVAL_TTL_MS,
      );
  const granted = await askPerson(runtime, approval);
  if (!granted) return "refusé par l'utilisateur";
  const usable = store.consumeApproval(sessionId, fingerprint, action.id);
  return usable ? undefined : "l'accord n'est plus valide";
}

function isStillOpen(approval: Approval | undefined): approval is Approval {
  return approval?.status === "pending" && approval.expiresAt > Date.now();
}

async function askPerson(runtime: Runtime, approval: Approval): Promise<boolean> {
  const { store, sessionId } = runtime;
  const active = runtime.session.status === "running";
  if (active) store.setStatus(sessionId, "awaiting_approval", approval.id);
  const answer = await runtime.deps.approver(approval);
  if (answer === "suspended") throw new Suspended(approval.id);
  store.decideApproval(approval.id, answer === "granted");
  if (active) store.setStatus(sessionId, "running");
  return answer === "granted";
}
