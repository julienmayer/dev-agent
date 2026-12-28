import { resolve } from "node:path";
import { Engine, type StartOptions } from "../engine/engine.ts";
import { applyToOriginal } from "../engine/apply.ts";
import { Suspended } from "../engine/runtime.ts";
import { AgentError } from "../errors.ts";
import type { Limits, Session, TaskContract } from "../state.ts";
import type { Store } from "../store.ts";
import { escapeControl } from "../util.ts";
import { normalizeRepoPath } from "../workspace/paths.ts";
import { print, required, withStore, type Command } from "./command.ts";
import { Chat } from "./chat.ts";
import { createModel, loadConfig, resolveLimits, type Config } from "./config.ts";
import { withAgent, withEngine } from "./engine.ts";
import { runDoctor, type Diagnosis } from "./doctor.ts";
import { memory } from "./memory.ts";
import { limitOverrides, numberOption, permissions, type Values } from "./options.ts";
import { buildReport, EXIT_CODES, EXIT_USAGE, exportTrace, renderReport } from "./report.ts";

const usage = (message: string): AgentError => new AgentError("usage", message);

const configOf = (values: Values): Config => loadConfig(values.config, values.config !== undefined);

function report(store: Store, sessionId: string, values: Values): number {
  const result = buildReport(store, sessionId);
  print(values.json ? JSON.stringify(result, null, 2) : `\n${renderReport(result)}`);
  return EXIT_CODES[result.status];
}

function task(kind: TaskContract["kind"]): Command {
  return async (invocation) => {
    const { values, interruption } = invocation;
    const { signal } = interruption;
    const config = configOf(values);
    const limits = resolveLimits(config, limitOverrides(values));
    const adapter = createModel(chosenModel(values, config), limits, config);
    const options = startOptions(
      kind,
      required(invocation.args, 0, kind === "change" ? "objectif" : "question"),
      values,
      limits,
    );
    return withAgent(invocation, config, async (deps) => {
      const engine = new Engine(deps, adapter);
      const session = await engine.create(options, signal);
      deps.onNotice?.(`session ${session.id}`);
      await engine.drive(session.id, signal);
      return report(deps.store, session.id, values);
    });
  };
}

function startOptions(
  kind: TaskContract["kind"],
  objective: string,
  values: Values,
  limits: Limits,
): StartOptions {
  return {
    repoPath: resolve(values.repo ?? "."),
    contract: contractOf(kind, objective, values),
    limits,
    repoMap: !values["no-map"],
    includeUntracked: values.include ?? [],
  };
}

const chat: Command = async (invocation) => {
  const { args, values, interruption } = invocation;
  const config = configOf(values);
  const limits = resolveLimits(config, limitOverrides(values));
  return withAgent(invocation, config, async (deps, terminal) => {
    const session = args[0] === undefined ? undefined : deps.store.session(args[0]);
    if (session && session.contract.kind !== "chat") throw usage(`${session.id} n'est pas une conversation`);
    return new Chat({
      deps,
      adapter: createModel(session?.config.model ?? chosenModel(values, config), limits, config),
      terminal,
      interruption,
      limits,
      ...(session && { sessionId: session.id }),
      start: (objective) => startOptions("chat", objective, values, limits),
    }).run();
  });
};

function chosenModel(values: Values, config: Config): string {
  const model = values.model ?? process.env["DEVAGENT_MODEL"] ?? config.model;
  if (!model) {
    throw usage(
      "choisir un modèle avec --model, DEVAGENT_MODEL ou la configuration (ou lancer : devagent demo)",
    );
  }
  return model;
}

function contractOf(kind: TaskContract["kind"], objective: string, values: Values): TaskContract {
  const { constraint = [], scope = [], protect = [], check = kind === "change" ? ["test"] : [] } = values;
  return {
    kind,
    objective,
    constraints: constraint,
    granted: permissions(values),
    scope: scope.map(normalizeRepoPath),
    protectedPaths: protect.map(normalizeRepoPath),
    requiredChecks: kind === "question" ? [] : check,
    preserveApi: values["preserve-api"] ?? false,
  };
}

const RESUMABLE: ReadonlySet<Session["status"]> = new Set([
  "running",
  "awaiting_approval",
  "reconciling",
  "budget_exhausted",
]);

const resume: Command = async (invocation) => {
  const { args, values, interruption } = invocation;
  const id = required(args, 0, "session");
  const config = configOf(values);
  return withAgent(invocation, config, async (deps) => {
    const session = deps.store.session(id);
    if (!RESUMABLE.has(session.status)) throw usage(`la session ${id} est terminée (${session.status})`);
    const overrides = limitOverrides(values);
    const limits = resolveLimits(config, { ...session.config.limits, ...overrides });
    if (Object.keys(overrides).length > 0) deps.store.updateLimits(id, limits);
    await new Engine(deps, createModel(session.config.model, limits, config)).drive(id, interruption.signal);
    return report(deps.store, id, values);
  });
};

const apply: Command = async (invocation) => {
  const id = required(invocation.args, 0, "session");
  return withEngine(invocation, configOf(invocation.values), async (deps) => {
    try {
      const outcome = await applyToOriginal(deps, id, invocation.interruption.signal);
      print(escapeControl(outcome.content));
      return outcome.status === "ok" ? 0 : 1;
    } catch (error) {
      if (!(error instanceof Suspended)) throw error;
      const approval = deps.store.approval(error.message);
      print(
        `${approval.description}\n\nAccord attendu : devagent approve ${id}, puis relancer devagent apply ${id}`,
      );
      return EXIT_CODES.awaiting_approval;
    }
  });
};

const cancel: Command = async (invocation) => {
  const id = required(invocation.args, 0, "session");
  return withEngine(invocation, configOf(invocation.values), async (deps) => {
    if (!RESUMABLE.has(deps.store.session(id).status)) throw usage(`la session ${id} est déjà terminée`);
    await Engine.cancel(deps, id);
    print(`session ${id} annulée`);
    return 0;
  });
};

function answer(granted: boolean): Command {
  return ({ args }) =>
    withStore((store) => {
      const id = required(args, 0, "session");
      const pending = store.approvals(id).filter((approval) => approval.status === "pending");
      if (pending.length === 0) throw usage(`aucune demande d'accord en attente pour ${id}`);
      for (const approval of pending) {
        store.decideApproval(approval.id, granted);
        print(`${granted ? "Accordé, une seule fois" : "Refusé"} :\n${approval.description}`);
      }
      print(`\nPoursuivre avec : devagent ${nextCommand(store, id)} ${id}`);
      return 0;
    });
}

/** Commande qui reprend le travail là où l'accord l'avait suspendu. */
function nextCommand(store: Store, id: string): string {
  const applying = store.actions(id).some((action) => action.tool === "apply_original" && !action.outcome);
  if (applying) return "apply";
  return store.session(id).contract.kind === "chat" ? "chat" : "resume";
}

const sessions: Command = ({ values }) =>
  withStore((store) => {
    const rows = store.sessions().map(({ id, status, createdAt, repoPath, contract }) => ({
      id,
      status,
      createdAt: new Date(createdAt).toISOString(),
      repoPath,
      objective: contract.objective,
    }));
    if (values.json) print(JSON.stringify(rows, null, 2));
    else
      print(
        rows
          .map((r) =>
            escapeControl(
              `${r.id}  ${r.status.padEnd(17)} ${r.createdAt.slice(0, 16)}  ${r.objective.replace(/\s+/g, " ").slice(0, 70)}`,
            ),
          )
          .join("\n") || "aucune session",
      );
    return 0;
  });

const show: Command = ({ args, values }) =>
  withStore((store) => {
    report(store, required(args, 0, "session"), values);
    return 0;
  });

const exportSession: Command = ({ args }) =>
  withStore((store) => {
    print(JSON.stringify(exportTrace(store, required(args, 0, "session")), null, 2));
    return 0;
  });

const purge: Command = ({ args, values }) =>
  withStore((store) => {
    const days = numberOption(values, "older-than");
    if (days === undefined) {
      const id = required(args, 0, "session ou --older-than <jours>");
      store.purge(id);
      print(`session ${id} effacée`);
      return 0;
    }
    const limit = Date.now() - days * 86_400_000;
    // Une session encore reprenable n'est effacée que si elle est nommée explicitement.
    const old = store.sessions().filter((s) => s.updatedAt < limit && !RESUMABLE.has(s.status));
    for (const { id } of old) store.purge(id);
    print(`${old.length} session(s) terminée(s) effacée(s)`);
    return 0;
  });

const doctor: Command = async ({ values, interruption }) => {
  const checks = await runDoctor(configOf(values), interruption.signal);
  print(values.json ? JSON.stringify(checks, null, 2) : checks.map(diagnosisLine).join("\n"));
  return checks.some((check) => check.required && !check.ok) ? 1 : 0;
};

function diagnosisLine({ name, ok, required, detail }: Diagnosis): string {
  const state = ok ? "ok" : required ? "MANQUE" : "absent";
  return `${state.padEnd(7)} ${name} : ${detail}`;
}

const demo: Command = async ({ interruption }) =>
  (await import("../demo/demo.ts")).runDemo(interruption.signal);

export const COMMANDS: Record<string, Command> = {
  chat,
  run: task("change"),
  ask: task("question"),
  resume,
  apply,
  cancel,
  approve: answer(true),
  deny: answer(false),
  sessions,
  show,
  export: exportSession,
  purge,
  memory,
  doctor,
  demo,
};

export { EXIT_USAGE };
