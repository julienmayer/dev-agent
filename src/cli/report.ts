import { candidateDiff } from "../candidate.ts";
import { assessSession } from "../engine/criteria.ts";
import { AgentError } from "../errors.ts";
import { redactJson } from "../secrets.ts";
import type { Session, SessionStatus, StoredEvent } from "../state.ts";
import type { Store } from "../store.ts";
import { escapeControl } from "../util.ts";
import { renderDiff } from "../workspace/diff.ts";

/** Codes de sortie documentés dans le README. */
export const EXIT_CODES: Record<SessionStatus, number> = {
  succeeded: 0,
  awaiting_user: 0,
  failed: 1,
  awaiting_approval: 3,
  budget_exhausted: 4,
  running: 5,
  reconciling: 5,
  cancelled: 130,
};
export const EXIT_USAGE = 2;

export interface Report {
  session: string;
  status: SessionStatus;
  reason: string | null;
  model: string;
  answer: string | null;
  revision: number;
  diff: string;
  checks: {
    revision: number;
    profile: string;
    targets: string[];
    verdict: string;
    tests: { total: number; passed: number; failed: number; skipped: number } | null;
    failedTests: string[];
  }[];
  warnings: string[];
  pendingApprovals: { id: string; description: string }[];
  applied: boolean;
  excluded: Session["config"]["excluded"];
  usage: Session["usage"];
}

/** Résumé final établi depuis l'état durable, jamais depuis les affirmations du modèle. */
export function buildReport(store: Store, sessionId: string): Report {
  const session = store.session(sessionId);
  const last = store.messages(sessionId).findLast((m) => m.role === "assistant");
  return {
    session: session.id,
    status: session.status,
    reason: session.reason,
    model: session.config.model,
    answer: last?.role === "assistant" && !last.toolCalls ? (last.content ?? null) : null,
    revision: session.revision,
    diff: renderDiff(candidateDiff(store, sessionId, session.revision)),
    checks: store.evidence(sessionId).map(({ revision, profile, targets, outcome }) => ({
      revision,
      profile,
      targets,
      verdict: outcome.verdict,
      tests: outcome.tests,
      failedTests: outcome.failedTests,
    })),
    warnings: session.revision > 0 ? reviewWarnings(store, sessionId) : [],
    pendingApprovals: store
      .approvals(sessionId)
      .filter((a) => a.status === "pending")
      .map(({ id, description }) => ({ id, description })),
    applied: store.events(sessionId).some((event) => event.type === "original.applied"),
    excluded: session.config.excluded,
    usage: session.usage,
  };
}

function reviewWarnings(store: Store, sessionId: string): string[] {
  try {
    return assessSession(store, sessionId).warnings;
  } catch (error) {
    if (!(error instanceof AgentError)) throw error;
    return ["dépôt original inaccessible : le travail local n'a pas pu être comparé"];
  }
}

const LABELS: Record<SessionStatus, string> = {
  running: "interrompue, à reprendre",
  awaiting_user: "conversation ouverte",
  awaiting_approval: "en attente d'accord",
  reconciling: "issue d'une action inconnue, à réconcilier",
  succeeded: "réussie",
  failed: "échouée",
  cancelled: "annulée",
  budget_exhausted: "budget épuisé",
};

export function renderReport(report: Report): string {
  const { status, reason, answer, diff, revision, checks, warnings, session } = report;
  const sections = [
    `Session ${session} : ${LABELS[status]}${reason ? `\n${reason}` : ""}`,
    answer && `Réponse du modèle\n${answer}`,
    diff && `Diff proposé (révision ${revision})\n${diff.trimEnd()}`,
    listSection("Preuves", checks.map(checkLine)),
    listSection("À relire", warnings),
    ...report.pendingApprovals.map((approval) => approvalSection(session, approval)),
    excludedLine(report.excluded),
    usageLine(report.usage),
    diff && nextStep(report),
  ];
  return escapeControl(sections.filter(Boolean).join("\n\n"));
}

const listSection = (title: string, items: readonly string[]): string =>
  items.length > 0 ? `${title}\n${items.map((item) => `- ${item}`).join("\n")}` : "";

const approvalSection = (session: string, { id, description }: Report["pendingApprovals"][number]): string =>
  `Accord demandé (${id})\n${description}\n→ devagent approve ${session}  ou  devagent deny ${session}`;

const MAX_LISTED_EXCLUSIONS = 8;

function excludedLine(excluded: Report["excluded"]): string {
  if (excluded.length === 0) return "";
  const listed = excluded.slice(0, MAX_LISTED_EXCLUSIONS).map(({ path, reason }) => `${path} (${reason})`);
  const others = excluded.length - listed.length;
  return `Fichiers non transmis à l'agent : ${listed.join(", ")}${others > 0 ? ` et ${others} autres` : ""}`;
}

function usageLine({
  turns,
  toolCalls,
  measured,
  activeMs,
  costUsd,
  unknownGenerations,
}: Report["usage"]): string {
  const parts = [
    `${turns} tours`,
    `${toolCalls} appels`,
    `${measured.input} tokens lus dont ${measured.cachedInput} en cache`,
    `${measured.output} produits`,
    `${(activeMs / 1000).toFixed(1)} s`,
    `${costUsd.toFixed(4)} $ estimés`,
  ];
  if (unknownGenerations > 0) parts.push(`${unknownGenerations} génération(s) à l'usage inconnu`);
  return `Usage : ${parts.join(", ")}`;
}

const nextStep = ({ applied, session }: Report): string =>
  applied
    ? "Modification appliquée au dépôt original."
    : `Modification NON appliquée au dépôt original. Pour l'appliquer : devagent apply ${session}`;

function checkLine({
  revision,
  profile,
  targets,
  verdict,
  tests,
  failedTests,
}: Report["checks"][number]): string {
  const counts = tests
    ? ` · ${tests.passed}/${tests.total} tests réussis${tests.skipped > 0 ? `, ${tests.skipped} ignorés` : ""}`
    : "";
  const failing = failedTests.length > 0 ? ` · en échec : ${failedTests.join(" ; ")}` : "";
  return `${revision === 0 ? "état initial" : `révision ${revision}`} · ${profile}${targets.length > 0 ? ` (${targets.join(", ")})` : ""} : ${verdict}${counts}${failing}`;
}

/** Trace exportable : décisions, durées et usage, sans contenu de fichier ni message. */
export function exportTrace(store: Store, sessionId: string): { session: unknown; events: StoredEvent[] } {
  const { id, status, reason, config, usage, createdAt, updatedAt, revision } = store.session(sessionId);
  return redactJson({
    session: {
      id,
      status,
      reason,
      model: config.model,
      limits: config.limits,
      repoMap: config.repoMap,
      revision,
      usage,
      createdAt,
      updatedAt,
    },
    events: store.events(sessionId),
  });
}
