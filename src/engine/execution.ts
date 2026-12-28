import { z } from "zod";
import { AgentError, errorMessage } from "../errors.ts";
import { effectFingerprint } from "../policy.ts";
import { redact } from "../secrets.ts";
import type { Action, ActionStatus, ToolOutcome } from "../state.ts";
import { runCheckTool } from "../tools/check.ts";
import { runCommand } from "../tools/command.ts";
import { containerName, failure, type ToolPlan, type ToolRun } from "../tools/tool.ts";
import { authorize } from "./authorization.ts";
import type { Runtime } from "./runtime.ts";

/** Résout l'action contre l'état courant. Rappelée après un accord pour vérifier que rien n'a changé. */
export type Resolve = () => ToolPlan;

/** Issue d'une action, avant l'écriture de son reçu. */
interface Completion {
  status: ActionStatus;
  run: ToolRun;
}

const STATUS_OF: Record<ToolOutcome["status"], ActionStatus> = {
  ok: "done",
  error: "failed",
  denied: "denied",
  cancelled: "cancelled",
};

/** Mène une action jusqu'à son reçu. Une action déjà terminée n'est jamais rejouée. */
export async function runAction(runtime: Runtime, action: Action, resolve: Resolve): Promise<ToolOutcome> {
  if (action.outcome) return action.outcome;
  const started = performance.now();
  if (action.status === "intent") await reconcile(runtime, action);
  const completion = await perform(runtime, action, resolve);
  return writeReceipt(runtime, action, completion, Math.round(performance.now() - started));
}

async function perform(runtime: Runtime, action: Action, resolve: Resolve): Promise<Completion> {
  const plan = tryPlan(resolve);
  if (isCompletion(plan)) return plan;
  if (plan.alreadyDone) return { status: "done", run: plan.alreadyDone };
  if (plan.once && action.attempt > 0) {
    return failed(
      new AgentError(
        "unknown_outcome",
        "appel interrompu, son effet a pu se produire : le vérifier avant de recommencer",
      ),
    );
  }
  if (action.attempt >= runtime.session.config.limits.maxAttempts) {
    return failed(new AgentError("too_many_attempts", "action interrompue trop de fois, abandonnée"));
  }

  const refusal = await authorize(runtime, action, plan.effect);
  if (refusal !== undefined) return stopped("denied", `refusé : ${refusal}`);
  const confirmed = planAgain(runtime, plan, resolve);
  if (isCompletion(confirmed)) return confirmed;
  if (runtime.signal.aborted) return stopped("cancelled", "annulé avant exécution");
  return execute(runtime, action, confirmed);
}

function tryPlan(resolve: Resolve): ToolPlan | Completion {
  try {
    return resolve();
  } catch (error) {
    return failed(error);
  }
}

/** Un accord ne vaut que pour l'effet montré : s'il a changé pendant l'attente, l'action échoue. */
function planAgain({ sessionId }: Runtime, approved: ToolPlan, resolve: Resolve): ToolPlan | Completion {
  const current = tryPlan(resolve);
  if (isCompletion(current)) return current;
  if (effectFingerprint(sessionId, current.effect) === effectFingerprint(sessionId, approved.effect)) {
    return current;
  }
  return failed(
    new AgentError(
      "changed_since_approval",
      "l'état a changé depuis l'accord : une nouvelle décision est nécessaire",
    ),
  );
}

/** Note l'intention, puis agit. */
async function execute(runtime: Runtime, action: Action, plan: ToolPlan): Promise<Completion> {
  runtime.checkpoint("before_intent", action.tool);
  const { attempt } = runtime.store.markIntent(action.id, runtime.candidate.revision);
  runtime.checkpoint("after_intent", action.tool);
  let run: ToolRun;
  try {
    run = await runtime.timed((signal) => plan.run({ actionId: action.id, attempt, signal }));
  } catch (error) {
    // Une issue inconnue ne reçoit pas de reçu : la reprise devra d'abord observer l'état réel.
    if (error instanceof AgentError && error.kind === "unknown") throw error;
    return failed(error);
  }
  runtime.checkpoint("after_effect", action.tool);
  return { status: STATUS_OF[run.outcome.status], run };
}

function writeReceipt(
  runtime: Runtime,
  action: Action,
  { status, run }: Completion,
  durationMs: number,
): ToolOutcome {
  const outcome: ToolOutcome = { ...run.outcome, content: redact(run.outcome.content) };
  runtime.store.transaction(() => {
    run.commit?.();
    runtime.store.finishAction(action.id, status, outcome, durationMs);
  });
  runtime.checkpoint("after_receipt", action.tool);
  return outcome;
}

const CONTAINER_TOOLS = new Set([runCheckTool.definition.name, runCommand.definition.name]);

/** Observe l'état réel d'une action dont le reçu manque, avant toute nouvelle tentative. */
export async function reconcile(runtime: Runtime, action: Action): Promise<void> {
  const finding = CONTAINER_TOOLS.has(action.tool)
    ? await removeOrphanContainer(runtime, action)
    : "aucun effet enregistré dans la session";
  runtime.store.append(runtime.sessionId, { type: "action.reconciled", actionId: action.id, finding });
  runtime.notice(`reprise de ${action.tool} : ${finding}`);
}

/** Échoue en « issue inconnue » si Docker ne peut pas confirmer l'absence du conteneur. */
async function removeOrphanContainer({ deps }: Runtime, action: Action): Promise<string> {
  const existed = await deps.sandbox.remove(containerName(action.id));
  return existed ? "conteneur interrompu supprimé" : "aucun conteneur en cours";
}

const isCompletion = (value: ToolPlan | Completion): value is Completion => "status" in value;

const failed = (error: unknown): Completion => ({
  status: "failed",
  run: { outcome: describeFailure(error) },
});

const stopped = (status: "denied" | "cancelled", reason: string): Completion => ({
  status,
  run: { outcome: failure(status, reason, status) },
});

function describeFailure(error: unknown): ToolOutcome {
  if (error instanceof z.ZodError) {
    return failure("invalid_arguments", `arguments invalides :\n${z.prettifyError(error)}`);
  }
  if (error instanceof AgentError) return failure(error.code, error.message);
  return failure("tool_failure", errorMessage(error));
}
