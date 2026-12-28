import { Candidate, candidateDiff } from "../candidate.ts";
import type { CheckOutcome } from "../checks.ts";
import type { Evidence } from "../state.ts";
import type { Store } from "../store.ts";
import { sessionHumanChanges } from "../tools/git.ts";
import { decodeText } from "../util.ts";
import { readObject } from "../workspace/git.ts";
import { assess, type Assessment } from "./verification.ts";

/** Dernier contrôle complet (sans cible restreinte) de chaque profil pour une révision. */
export function completeChecks(evidence: readonly Evidence[], revision: number): Map<string, CheckOutcome> {
  return new Map(
    evidence
      .filter((e) => e.revision === revision && e.targets.length === 0)
      .map((e) => [e.profile, e.outcome]),
  );
}

/** Évalue les critères de fin depuis l'état durable seul. Utilisée aussi par le résumé. */
export function assessSession(store: Store, sessionId: string): Assessment {
  const session = store.session(sessionId);
  const candidate = new Candidate(store, sessionId);
  const changes = candidateDiff(store, sessionId, session.revision);
  const evidence = store.evidence(sessionId);
  const touched = new Set(changes.map((change) => change.path));
  const base = new Map(
    [...candidate.baseContents()].flatMap(([path, data]) =>
      touched.has(path) ? [[path, decodeText(data) ?? ""] as const] : [],
    ),
  );
  const committed = new Map(
    sessionHumanChanges(session, candidate).flatMap(({ path, committed: entry }) =>
      touched.has(path) && entry
        ? [[path, decodeText(readObject(session.repoPath, entry.object)) ?? ""] as const]
        : [],
    ),
  );
  return assess({
    contract: session.contract,
    changes,
    committed,
    base,
    candidate: new Map(changes.map(({ path }) => [path, candidate.text(path) ?? ""])),
    baseline: completeChecks(evidence, 0),
    final: completeChecks(evidence, session.revision),
  });
}
