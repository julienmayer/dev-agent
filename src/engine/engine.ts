import { Candidate } from "../candidate.ts";
import { DEFAULT_IMAGE, describeOutcome, isConclusive } from "../checks.ts";
import { AgentError } from "../errors.ts";
import {
  ModelError,
  type Generation,
  type ModelAdapter,
  type ModelInfo,
  type ToolDefinition,
} from "../models/adapter.ts";
import { redact, redactJson } from "../secrets.ts";
import type { Action, Limits, Session, SessionStatus, TaskContract } from "../state.ts";
import { MCP_PREFIX } from "../tools/mcp.ts";
import { runCheckTool } from "../tools/check.ts";
import { toolsFor } from "../tools/index.ts";
import { renderMap } from "../tools/map.ts";
import { failure, ok, type Tool, type ToolContext } from "../tools/tool.ts";
import { assistantMessage, HistoryError, validateHistory } from "../types.ts";
import { canonicalJson } from "../util.ts";
import { captureSnapshot } from "../workspace/snapshot.ts";
import { buildContext, requestKey, type BuiltContext } from "./context.ts";
import { assessSession, completeChecks } from "./criteria.ts";
import { currentActions, currentExchange } from "./exchange.ts";
import { reconcile, runAction } from "./execution.ts";
import { generate, settleOrphanReservation } from "./generation.ts";
import { ENGINE_PREFIX, systemPrompt } from "./prompt.ts";
import { BudgetExhausted, Runtime, Suspended, type EngineDependencies } from "./runtime.ts";

const MAX_IDENTICAL_REQUESTS = 3;
const MAX_CONSECUTIVE_FAILURES = 6;
/** Rappels du moteur (conclusion prématurée, réponse inexploitable) avant abandon. */
const MAX_REMINDERS = 3;
const OPENING_MAP_FILES = 25;

export interface StartOptions {
  repoPath: string;
  contract: TaskContract;
  limits: Limits;
  repoMap: boolean;
  includeUntracked?: readonly string[];
}

/** Issue d'un pilotage : statut terminal, ou statut suspendu qu'une reprise peut poursuivre. */
interface Ending {
  status: SessionStatus;
  reason: string;
}

export class Engine {
  private readonly deps: EngineDependencies;
  private readonly adapter: ModelAdapter;

  constructor(deps: EngineDependencies, adapter: ModelAdapter) {
    this.deps = deps;
    this.adapter = adapter;
  }

  /** Crée une session durable à partir de l'état réel du dépôt. */
  async create(options: StartOptions, signal: AbortSignal): Promise<Session> {
    const info = await this.adapter.describe(signal);
    if (info.contextTokens !== null && options.limits.contextTokens > info.contextTokens) {
      throw new AgentError(
        "context_too_large",
        `${info.id} accepte au plus ${info.contextTokens} tokens de contexte`,
      );
    }
    const unknown = options.contract.requiredChecks.filter(
      (name) => !Object.hasOwn(this.deps.profiles, name),
    );
    if (unknown.length > 0) {
      throw new AgentError("unknown_profile", `profil de contrôle inconnu : ${unknown.join(", ")}`);
    }
    const snapshot = captureSnapshot(options.repoPath, options.includeUntracked);
    return this.deps.store.createSession({
      repoPath: snapshot.root,
      contract: {
        ...options.contract,
        objective: redact(options.contract.objective),
        constraints: options.contract.constraints.map(redact),
      },
      config: {
        model: info.id,
        limits: options.limits,
        repoMap: options.repoMap,
        head: snapshot.head,
        excluded: snapshot.excluded,
      },
      files: snapshot.files,
    });
  }

  /** Pilote une session jusqu'à une issue terminale ou une suspension. Sert aussi à la reprise. */
  async drive(sessionId: string, signal: AbortSignal): Promise<Session> {
    const { store } = this.deps;
    store.acquirePilot(sessionId);
    const candidate = new Candidate(store, sessionId);
    const runtime = new Runtime(this.deps, candidate, signal);
    try {
      const info = await this.reopen(runtime);
      const ending = forConversation(
        runtime.session,
        await this.loop(runtime, info).catch((error: unknown) => endingOf(runtime, error)),
      );
      if (ending.status === "cancelled") await cancelPending(runtime);
      // Une conversation continue : seuls les appels du modèle tombent, pas une application en attente d'accord.
      if (ending.status === "awaiting_user") await cancelPending(runtime, ({ callId }) => callId !== null);
      if (ending.status === "budget_exhausted") await this.finalChecks(runtime).catch(() => undefined);
      store.setStatus(sessionId, ending.status, ending.reason);
      return store.session(sessionId);
    } finally {
      candidate.close();
      store.releasePilot();
    }
  }

  /** Annule une session suspendue, sans solliciter le modèle. */
  static async cancel(deps: EngineDependencies, sessionId: string): Promise<Session> {
    deps.store.acquirePilot(sessionId);
    const candidate = new Candidate(deps.store, sessionId);
    try {
      await cancelPending(new Runtime(deps, candidate, AbortSignal.abort()));
      deps.store.setStatus(sessionId, "cancelled", "annulé par l'utilisateur");
      return deps.store.session(sessionId);
    } finally {
      deps.store.releasePilot();
    }
  }

  private async reopen(runtime: Runtime): Promise<ModelInfo> {
    const { status, config } = runtime.session;
    const info = await this.adapter.describe(runtime.signal);
    if (info.id !== config.model) {
      throw new AgentError("model_mismatch", `la session utilise ${config.model}, pas ${info.id}`);
    }
    const interrupted = runtime.store.actions(runtime.sessionId).some((action) => action.status === "intent");
    if (status === "running" && interrupted) {
      runtime.store.setStatus(runtime.sessionId, "reconciling", "actions sans reçu");
    }
    if (runtime.session.status !== "running") {
      runtime.store.setStatus(runtime.sessionId, "running", "reprise");
    }
    settleOrphanReservation(runtime);
    return info;
  }

  private async loop(runtime: Runtime, info: ModelInfo): Promise<Ending> {
    const refusal = await this.prepare(runtime, info);
    if (refusal) return refusal;
    for (;;) {
      runtime.signal.throwIfAborted();
      const ending =
        (await this.runPendingCalls(runtime)) ??
        (claimsToBeDone(runtime) ? await this.conclude(runtime) : undefined) ??
        (await this.nextTurn(runtime, info));
      if (ending) return ending;
    }
  }

  private async prepare(runtime: Runtime, info: ModelInfo): Promise<Ending | undefined> {
    if (info.location === "remote") {
      const refusal = await this.authorizeEgress(runtime, info);
      if (refusal) return { status: "failed", reason: refusal };
    }
    if (runtime.session.contract.kind !== "question") await this.ensureChecks(runtime, 0);
    return undefined;
  }

  /** L'envoi au modèle distant est une action du moteur : autorisée une fois par session et par destination. */
  private async authorizeEgress(runtime: Runtime, { endpoint, id }: ModelInfo): Promise<string | undefined> {
    const args = { endpoint, model: id };
    const authorized = runtime.store
      .actions(runtime.sessionId)
      .some(
        (a) =>
          a.tool === "model_egress" &&
          a.status === "done" &&
          canonicalJson(a.arguments) === canonicalJson(args),
      );
    if (authorized) return undefined;
    const action = this.engineAction(runtime, "model_egress", args);
    const outcome = await runAction(runtime, action, () => ({
      effect: { kind: "egress", ...args },
      run: () => ok("envoi autorisé"),
    }));
    return outcome.status === "ok" ? undefined : `envoi au modèle distant ${outcome.content}`;
  }

  /** Reprend l'action équivalente restée sans reçu si elle existe, sinon la crée. */
  private engineAction(runtime: Runtime, tool: string, args: unknown): Action {
    const { store, sessionId } = runtime;
    const wanted = requestKey({ tool, arguments: args, revision: runtime.candidate.revision });
    const existing = store
      .actions(sessionId)
      .find((a) => a.callId === null && !a.outcome && requestKey(a) === wanted);
    return (
      existing ??
      store.addAction({
        sessionId,
        turn: runtime.session.usage.turns,
        callId: null,
        tool,
        arguments: args,
        revision: runtime.candidate.revision,
      })
    );
  }

  // --- Tours ---------------------------------------------------------------

  private async nextTurn(runtime: Runtime, info: ModelInfo): Promise<Ending | undefined> {
    const { usage, config } = runtime.session;
    if (usage.turns >= config.limits.maxTurns) throw new BudgetExhausted("nombre maximal de tours atteint");
    const tools = [...this.availableTools(runtime).values()].map((tool) => tool.definition);
    const { messages, tokens } = this.composeContext(runtime, tools);
    const generation = await generate(runtime, {
      adapter: this.adapter,
      info,
      messages,
      tools,
      inputTokens: tokens,
    });
    switch (generation.finish) {
      case "filtered":
        return { status: "failed", reason: "réponse bloquée par le fournisseur" };
      case "length":
        return this.remind(
          runtime,
          "Ta réponse a été tronquée et aucun appel n'a été exécuté. Recommence plus brièvement.",
        );
      case "complete":
        return this.record(runtime, generation);
    }
  }

  private composeContext(runtime: Runtime, tools: readonly ToolDefinition[]): BuiltContext {
    const { store, sessionId, session, candidate } = runtime;
    const { contextTokens, outputTokens } = session.config.limits;
    const context = buildContext({
      system: systemPrompt(session, Object.keys(this.deps.profiles), this.deps.skills),
      opening: this.opening(runtime),
      history: store.messages(sessionId),
      tools,
      contextTokens,
      outputTokens,
      actions: store.actions(sessionId),
      tree: candidate.tree,
      evidence: store.evidence(sessionId),
      revision: candidate.revision,
    });
    const { messages: _messages, ...measures } = context;
    store.append(sessionId, { type: "context.built", turn: session.usage.turns + 1, ...measures });
    return context;
  }

  /** Enregistre ensemble le message complet et les actions qu'il demande. */
  private record(runtime: Runtime, generation: Generation): Ending | undefined {
    try {
      this.saveAnswer(runtime, generation);
      return undefined;
    } catch (error) {
      if (!(error instanceof HistoryError)) throw error;
      return this.remind(
        runtime,
        `Ta réponse est inexploitable (${error.message}). Appelle un outil ou conclus par du texte.`,
      );
    }
  }

  private saveAnswer({ store, sessionId, session, candidate }: Runtime, generation: Generation): void {
    const calls = generation.toolCalls.map((call) => ({ ...call, arguments: redactJson(call.arguments) }));
    const message = assistantMessage(redact(generation.text), calls);
    validateHistory([...store.messages(sessionId), message], { allowPending: true });
    store.transaction(() => {
      store.addMessage(sessionId, message);
      for (const { id, name, arguments: args } of calls) {
        store.addAction({
          sessionId,
          turn: session.usage.turns,
          callId: id,
          tool: name,
          arguments: args,
          revision: candidate.revision,
        });
      }
    });
  }

  private remind(runtime: Runtime, text: string): Ending | undefined {
    const { store, sessionId } = runtime;
    const reminders = currentExchange(store, sessionId).filter((m) => m.role === "user");
    if (reminders.length >= MAX_REMINDERS) {
      return {
        status: "failed",
        reason: `aucune conclusion acceptable après ${MAX_REMINDERS} rappels : ${text}`,
      };
    }
    store.addMessage(sessionId, { role: "user", content: `${ENGINE_PREFIX} ${text}` });
    return undefined;
  }

  /** Demande initiale et repères calculés, recomposés à chaque tour depuis l'état de référence. */
  private opening(runtime: Runtime): string {
    const { session, candidate, store, sessionId } = runtime;
    const parts = [session.contract.objective];
    if (session.config.repoMap) {
      parts.push(
        `Carte du dépôt (données) :\n${renderMap(session, candidate, session.contract.objective, OPENING_MAP_FILES).text}`,
      );
    }
    const baseline = completeChecks(store.evidence(sessionId), 0);
    for (const [profile, outcome] of baseline) {
      parts.push(`État initial (données) :\n${describeOutcome(profile, outcome)}`);
    }
    return redact(parts.join("\n\n"));
  }

  // --- Appels d'outils -----------------------------------------------------

  private async runPendingCalls(runtime: Runtime): Promise<Ending | undefined> {
    const { store, sessionId } = runtime;
    for (const action of store.actions(sessionId).filter((a) => a.callId !== null && !a.outcome)) {
      runtime.signal.throwIfAborted();
      const { usage, config } = runtime.session;
      if (usage.toolCalls >= config.limits.maxToolCalls) {
        throw new BudgetExhausted("nombre maximal d'appels d'outils atteint");
      }
      const outcome = await this.runCall(runtime, action);
      runtime.notice(
        `${action.tool} ${JSON.stringify(action.arguments).slice(0, 120)} → ${outcome.code ?? outcome.status}`,
      );
      store.updateUsage(sessionId, (u) => void u.toolCalls++);
      const stuck = stuckReason(currentActions(store, sessionId).filter((a) => a.outcome));
      if (stuck) return { status: "failed", reason: stuck };
    }
    return undefined;
  }

  private runCall(runtime: Runtime, action: Action) {
    const tools = this.availableTools(runtime);
    const tool = tools.get(action.tool);
    return runAction(runtime, action, () => {
      if (!tool) {
        throw new AgentError(
          "unknown_tool",
          `outil inconnu ou indisponible : ${action.tool}. Disponibles : ${[...tools.keys()].join(", ")}`,
        );
      }
      return tool.plan(action.arguments, this.toolContext(runtime));
    });
  }

  /** Quand le budget d'appels s'épuise, seuls les contrôles restent possibles. */
  private availableTools({ session }: Runtime): Map<string, Tool> {
    const tools = toolsFor(session, this.deps.extensions);
    const { maxToolCalls, reservedToolCalls } = session.config.limits;
    const reserving =
      session.contract.kind === "change" && session.usage.toolCalls >= maxToolCalls - reservedToolCalls;
    return reserving ? new Map([...tools].filter(([name]) => name === runCheckTool.definition.name)) : tools;
  }

  private toolContext({ store, session, candidate }: Runtime): ToolContext {
    const { sandbox, profiles, commandImage = DEFAULT_IMAGE } = this.deps;
    return { store, session, candidate, sandbox, profiles, commandImage };
  }

  // --- Fin de tâche --------------------------------------------------------

  /** Lance les contrôles exigés qui manquent encore sur la révision courante. */
  private async ensureChecks(runtime: Runtime, revision: number): Promise<void> {
    if (runtime.candidate.revision !== revision) return;
    for (const profile of runtime.session.contract.requiredChecks) {
      const known = completeChecks(runtime.store.evidence(runtime.sessionId), revision).get(profile);
      if (known && isConclusive(known)) continue;
      const args = { profile, targets: [] };
      const action = this.engineAction(runtime, "run_check", args);
      const outcome = await runAction(runtime, action, () =>
        runCheckTool.plan(args, this.toolContext(runtime)),
      );
      runtime.notice(
        `contrôle ${revision === 0 ? "initial" : "final"} ${profile} → ${String(outcome.evidence?.["verdict"] ?? outcome.code)}`,
      );
    }
  }

  private async finalChecks(runtime: Runtime): Promise<void> {
    if (runtime.session.contract.kind !== "question" && runtime.candidate.revision > 0) {
      await this.ensureChecks(runtime, runtime.candidate.revision);
    }
  }

  private async conclude(runtime: Runtime): Promise<Ending | undefined> {
    const { kind } = runtime.session.contract;
    if (kind === "question" || (kind === "chat" && !hasEdited(runtime))) {
      return { status: "succeeded", reason: "réponse fournie" };
    }
    await this.finalChecks(runtime);
    runtime.signal.throwIfAborted();
    const problems = assessSession(this.deps.store, runtime.sessionId).problems.filter(
      // Dans une conversation, revenir à l'état initial est un résultat comme un autre.
      ({ code }) => kind === "change" || code !== "no_change",
    );
    if (problems.length === 0) {
      const { requiredChecks } = runtime.session.contract;
      const proven = requiredChecks.length > 0;
      return {
        status: "succeeded",
        reason: proven
          ? "critères vérifiés sur la révision finale"
          : "modification proposée, sans contrôle exigé",
      };
    }
    const summary = problems.map((p) => p.message).join(" ; ");
    if (problems.some((p) => !p.actionable)) return { status: "failed", reason: summary };
    return this.remind(runtime, `Conclusion refusée : ${summary}. Corrige, puis conclus.`);
  }
}

function claimsToBeDone({ store, sessionId }: Runtime): boolean {
  const last = store.messages(sessionId).at(-1);
  return last?.role === "assistant" && !last.toolCalls;
}

/** Vrai si le candidat a changé depuis la dernière demande de la personne. */
function hasEdited({ store, sessionId, candidate }: Runtime): boolean {
  const [first] = currentActions(store, sessionId);
  return first !== undefined && first.revision !== candidate.revision;
}

/** Une conversation survit à chaque réponse, à un échec comme à une interruption : la main revient à la personne. */
function forConversation({ contract }: Session, ending: Ending): Ending {
  const waiting = ending.status === "awaiting_approval" || ending.status === "reconciling";
  if (contract.kind !== "chat" || waiting) return ending;
  return { ...ending, status: "awaiting_user" };
}

function endingOf(runtime: Runtime, error: unknown): Ending {
  if (error instanceof Suspended) return { status: "awaiting_approval", reason: error.message };
  if (runtime.signal.aborted) return { status: "cancelled", reason: "annulé par l'utilisateur" };
  const { usage, config } = runtime.session;
  if (error instanceof BudgetExhausted) return { status: "budget_exhausted", reason: error.message };
  if (usage.activeMs >= config.limits.maxDurationMs) {
    return { status: "budget_exhausted", reason: "durée maximale atteinte" };
  }
  if (error instanceof ModelError) return { status: "failed", reason: `modèle : ${redact(error.message)}` };
  if (error instanceof AgentError) {
    return { status: error.kind === "unknown" ? "reconciling" : "failed", reason: error.message };
  }
  throw error; // défaut de programmation : la session reste reprenable
}

/** Une annulation interdit tout nouveau départ et vérifie le sort des actions en cours. */
async function cancelPending(runtime: Runtime, concerns = (_: Action) => true): Promise<void> {
  const { store, sessionId } = runtime;
  for (const action of store.actions(sessionId).filter((a) => !a.outcome && concerns(a))) {
    if (action.status === "intent") await reconcile(runtime, action);
    store.finishAction(action.id, "cancelled", failure("cancelled", "annulé", "cancelled"), 0);
  }
}

/** L'état d'un serveur MCP change hors de la session : la même demande n'y est vaine que si la réponse est la même. */
const repetitionKey = (action: Action): string =>
  action.tool.startsWith(MCP_PREFIX) ? `${requestKey(action)}${action.outcome?.content}` : requestKey(action);

/** Détecte une répétition sans progrès : même demande sur la même révision, ou échecs en série. */
function stuckReason(actions: readonly Action[]): string | undefined {
  const last = actions.at(-1);
  if (!last) return undefined;
  const key = repetitionKey(last);
  if (actions.filter((a) => repetitionKey(a) === key).length >= MAX_IDENTICAL_REQUESTS) {
    return `aucun progrès : ${last.tool} répété à l'identique`;
  }
  const recent = actions.slice(-MAX_CONSECUTIVE_FAILURES);
  const failing =
    recent.length === MAX_CONSECUTIVE_FAILURES && recent.every((a) => a.outcome?.status !== "ok");
  return failing ? `aucun progrès : ${MAX_CONSECUTIVE_FAILURES} échecs consécutifs` : undefined;
}
