import { isConclusive, type CheckOutcome, type TestCounts } from "../checks.ts";
import type { TaskContract } from "../state.ts";
import { apiSurface } from "../symbols.ts";
import type { FileChange } from "../workspace/diff.ts";

export interface VerificationInput {
  contract: TaskContract;
  changes: readonly FileChange[];
  /** Contenus texte par chemin, dans le commit de référence, l'instantané B et le candidat C. */
  committed: ReadonlyMap<string, string>;
  base: ReadonlyMap<string, string>;
  candidate: ReadonlyMap<string, string>;
  /** Contrôles complets par profil, sur B puis sur la révision finale. */
  baseline: ReadonlyMap<string, CheckOutcome>;
  final: ReadonlyMap<string, CheckOutcome>;
}

export interface Problem {
  code:
    | "no_change"
    | "check_missing"
    | "check_unavailable"
    | "check_failed"
    | "tests_removed"
    | "tests_skipped"
    | "api_changed";
  message: string;
  /** Vrai si le modèle peut encore y remédier. */
  actionable: boolean;
}

export interface Assessment {
  problems: Problem[];
  warnings: string[];
}

/** Critères de fin d'une modification. L'affirmation du modèle n'en fait pas partie. */
export function assess(input: VerificationInput): Assessment {
  if (input.changes.length === 0) {
    return {
      problems: [{ code: "no_change", message: "aucune modification n'a été proposée", actionable: true }],
      warnings: [],
    };
  }
  return {
    problems: [
      ...input.contract.requiredChecks.flatMap((profile) =>
        checkProblems(profile, input.baseline.get(profile), input.final.get(profile)),
      ),
      ...(input.contract.preserveApi ? apiProblems(input) : []),
    ],
    warnings: humanWorkWarnings(input),
  };
}

function checkProblems(
  profile: string,
  before: CheckOutcome | undefined,
  after: CheckOutcome | undefined,
): Problem[] {
  if (!after) {
    return [
      {
        code: "check_missing",
        message: `le contrôle ${profile} n'a pas été exécuté sur la révision finale`,
        actionable: false,
      },
    ];
  }
  if (!isConclusive(after)) {
    return [
      {
        code: "check_unavailable",
        message: `contrôle ${profile} non vérifié : ${after.output.slice(0, 300)}`,
        actionable: false,
      },
    ];
  }
  if (after.verdict !== "passed") {
    return [{ code: "check_failed", message: failureMessage(profile, before, after), actionable: true }];
  }
  return before?.tests && after.tests ? weakenedSuite(profile, before.tests, after.tests) : [];
}

/** Une suite qui passe parce qu'on a retiré ou ignoré des tests ne prouve rien. */
function weakenedSuite(profile: string, before: TestCounts, after: TestCounts): Problem[] {
  const problems: Problem[] = [];
  if (after.total < before.total) {
    problems.push({
      code: "tests_removed",
      message: `${profile} : ${after.total} tests exécutés contre ${before.total} au départ`,
      actionable: true,
    });
  }
  if (after.skipped > before.skipped) {
    problems.push({
      code: "tests_skipped",
      message: `${profile} : des tests sont désormais ignorés`,
      actionable: true,
    });
  }
  return problems;
}

/** Sépare les défaillances préexistantes des régressions. */
function failureMessage(profile: string, before: CheckOutcome | undefined, after: CheckOutcome): string {
  const known = new Set(before?.failedTests);
  const regressions = after.failedTests.filter((name) => !known.has(name));
  const persistent = after.failedTests.filter((name) => known.has(name));
  const details = [
    ...(regressions.length > 0 ? [`régressions : ${regressions.join(" ; ")}`] : []),
    ...(persistent.length > 0 ? [`échecs déjà présents au départ : ${persistent.join(" ; ")}`] : []),
  ];
  return `contrôle ${profile} : ${after.verdict}${details.length > 0 ? ` (${details.join(". ")})` : ""}`;
}

function apiProblems({ changes, base, candidate }: VerificationInput): Problem[] {
  return changes.flatMap(({ path, kind }) => {
    if (kind === "added" || !/\.[cm]?[jt]sx?$/.test(path)) return [];
    const now = new Set(apiSurface(candidate.get(path) ?? ""));
    const lost = apiSurface(base.get(path) ?? "").filter((item) => !now.has(item));
    return lost.length > 0
      ? [
          {
            code: "api_changed" as const,
            message: `API publique modifiée dans ${path} : ${lost.join(" ; ")}`,
            actionable: true,
          },
        ]
      : [];
  });
}

/** Lignes ajoutées localement par une personne et absentes du candidat. */
function humanWorkWarnings({ changes, committed, base, candidate }: VerificationInput): string[] {
  return changes.flatMap(({ path }) => {
    const local = base.get(path);
    if (local === undefined) return [];
    const original = new Set((committed.get(path) ?? local).split("\n"));
    const kept = new Set((candidate.get(path) ?? "").split("\n"));
    const lost = local
      .split("\n")
      .filter((line) => line.trim() !== "" && !original.has(line) && !kept.has(line));
    return lost.map(
      (line) =>
        `ligne ajoutée localement et modifiée par l'agent dans ${path} : ${line.trim().slice(0, 160)}`,
    );
  });
}
