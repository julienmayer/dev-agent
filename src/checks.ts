import { z } from "zod";
import { AgentError } from "./errors.ts";
import type { Sandbox, SandboxResult } from "./sandbox/sandbox.ts";
import { redact } from "./secrets.ts";
import type { RepoFile } from "./workspace/paths.ts";

/** Image Node officielle épinglée par empreinte. */
export const DEFAULT_IMAGE =
  "node:22.24.0-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e";

export const imageSchema = z
  .string()
  .regex(/@sha256:[0-9a-f]{64}$|^sha256:[0-9a-f]{64}$/, "l'image doit être épinglée par empreinte sha256");

export const checkProfileSchema = z.strictObject({
  kind: z.enum(["test", "lint", "build", "types"]),
  image: imageSchema,
  argv: z.array(z.string().min(1)).min(1),
  /** `node-tap` compte les tests réellement exécutés ; `exit-code` ne juge que le code de sortie. */
  parser: z.enum(["node-tap", "exit-code"]),
  timeoutMs: z.number().int().positive().max(600_000).default(60_000),
  /** Suffixes de fichiers acceptés comme cibles. Vide : aucune cible possible. */
  targetSuffixes: z.array(z.string().min(1)).default([]),
});
export type CheckProfile = z.infer<typeof checkProfileSchema>;
export type CheckProfiles = Record<string, CheckProfile>;

export const BUILTIN_PROFILES: CheckProfiles = {
  test: {
    kind: "test",
    image: DEFAULT_IMAGE,
    argv: ["node", "--test", "--test-reporter=tap"],
    parser: "node-tap",
    timeoutMs: 60_000,
    targetSuffixes: [".test.js", ".test.mjs", ".test.cjs", ".test.ts", ".test.mts"],
  },
};

export type Verdict =
  "passed" | "failed" | "no_tests" | "timeout" | "cancelled" | "unavailable" | "infrastructure_error";
export type FailureCause = "assertion" | "missing_dependency" | "syntax" | "runtime";

export interface TestCounts {
  total: number;
  passed: number;
  failed: number;
  skipped: number;
}

export interface CheckOutcome {
  verdict: Verdict;
  image: string;
  exitCode: number | null;
  end: SandboxResult["end"] | null;
  durationMs: number;
  tests: TestCounts | null;
  failedTests: string[];
  causes: FailureCause[];
  output: string;
  truncated: boolean;
}

const INCONCLUSIVE: ReadonlySet<Verdict> = new Set(["cancelled", "unavailable", "infrastructure_error"]);

/** Un contrôle qui n'a pas pu aboutir ne dit rien du code et devra être relancé. */
export const isConclusive = (outcome: CheckOutcome): boolean => !INCONCLUSIVE.has(outcome.verdict);

export interface CheckRun {
  name: string;
  profile: CheckProfile;
  targets: readonly string[];
  files: ReadonlyMap<string, RepoFile>;
  signal: AbortSignal;
}

/** Exécute un profil sur une copie jetable T. Sans isolation, le contrôle est déclaré indisponible. */
export async function runCheck(sandbox: Sandbox, run: CheckRun): Promise<CheckOutcome> {
  const { profile } = run;
  assertTargets(run);
  const reason = await sandbox.unavailableReason(profile.image);
  if (reason) return withoutRun(profile, "unavailable", reason);
  const result = await sandbox.run({
    name: run.name,
    image: profile.image,
    files: run.files,
    argv: [...profile.argv, ...run.targets],
    timeoutMs: profile.timeoutMs,
    signal: run.signal,
  });
  return interpret(profile, result);
}

function assertTargets({ profile, targets, files }: CheckRun): void {
  for (const target of targets) {
    const known =
      files.has(target) && !target.startsWith("-") && profile.targetSuffixes.some((s) => target.endsWith(s));
    if (!known) {
      throw new AgentError(
        "invalid_target",
        `cible inconnue ou non admise par ce profil : ${JSON.stringify(target)}`,
      );
    }
  }
}

function withoutRun(profile: CheckProfile, verdict: Verdict, output: string): CheckOutcome {
  return {
    verdict,
    image: profile.image,
    exitCode: null,
    end: null,
    durationMs: 0,
    tests: null,
    failedTests: [],
    causes: [],
    output,
    truncated: false,
  };
}

export function interpret(profile: CheckProfile, result: SandboxResult): CheckOutcome {
  const tap = profile.parser === "node-tap" ? parseTap(result.stdout) : null;
  const text = `${result.stdout}\n${result.stderr}`;
  return {
    verdict: verdictOf(profile, result, tap),
    image: profile.image,
    exitCode: result.exitCode,
    end: result.end,
    durationMs: result.durationMs,
    tests: tap?.counts ?? null,
    failedTests: tap?.failedTests ?? [],
    causes: result.exitCode === 0 ? [] : failureCauses(text),
    output: redact([result.stdout.trim(), result.stderr.trim()].filter(Boolean).join("\n--- stderr ---\n")),
    truncated: result.truncated,
  };
}

function verdictOf(profile: CheckProfile, { end, exitCode }: SandboxResult, tap: TapReport | null): Verdict {
  if (end === "timeout" || end === "cancelled") return end;
  if (end !== "exited" || exitCode === null) return "infrastructure_error";
  if (profile.parser === "exit-code") return exitCode === 0 ? "passed" : "failed";
  return tapVerdict(exitCode, tap);
}

function tapVerdict(exitCode: number, tap: TapReport | null): Verdict {
  if (!tap) return exitCode === 0 ? "infrastructure_error" : "failed";
  if (exitCode !== 0 || tap.counts.failed > 0) return "failed";
  return tap.counts.passed > 0 ? "passed" : "no_tests";
}

interface TapReport {
  counts: TestCounts;
  failedTests: string[];
}

/** Le résumé doit clore la sortie : un test qui imprime un faux résumé apparaît forcément avant. */
const TAP_SUMMARY =
  /\n# tests (\d+)\n# suites \d+\n# pass (\d+)\n# fail (\d+)\n# cancelled (\d+)\n# skipped (\d+)\n# todo (\d+)\n# duration_ms [\d.]+\s*$/;

export function parseTap(stdout: string): TapReport | null {
  const summary = TAP_SUMMARY.exec(stdout);
  if (!summary) return null;
  const [total = 0, pass = 0, fail = 0, cancelled = 0, skipped = 0, todo = 0] = summary.slice(1).map(Number);
  // Node compte un fichier sans aucun test comme un succès portant le nom du fichier.
  const emptyFiles = [...stdout.matchAll(/^ok \d+ - \/?\S+\.[cm]?[jt]s$/gm)].length;
  const failedTests = [...stdout.matchAll(/^\s*not ok \d+ - (.+)$/gm)].map((m) => m[1]!.trim());
  return {
    counts: {
      total: total - emptyFiles,
      passed: pass - emptyFiles,
      failed: fail + cancelled,
      skipped: skipped + todo,
    },
    failedTests: [...new Set(failedTests)].slice(0, 100),
  };
}

/** Distingue une mauvaise assertion d'une dépendance absente ou d'un code invalide. */
export function failureCauses(output: string): FailureCause[] {
  const causes: FailureCause[] = [];
  if (/ERR_ASSERTION|AssertionError/.test(output)) causes.push("assertion");
  if (
    /ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|Cannot find (module|package)|command not found|executable file not found/.test(
      output,
    )
  ) {
    causes.push("missing_dependency");
  }
  if (/\bSyntaxError\b|ERR_INVALID_TYPESCRIPT_SYNTAX/.test(output)) causes.push("syntax");
  return causes.length > 0 ? causes : ["runtime"];
}

/** Compte rendu court destiné au modèle et à l'utilisateur. */
export function describeOutcome(profile: string, outcome: CheckOutcome): string {
  const lines = [`contrôle ${profile} : ${outcome.verdict}`];
  if (outcome.exitCode !== null) lines.push(`code de sortie : ${outcome.exitCode}`);
  if (outcome.tests) {
    const { total, passed, failed, skipped } = outcome.tests;
    lines.push(`tests : ${total} exécutés, ${passed} réussis, ${failed} échoués, ${skipped} ignorés`);
  }
  if (outcome.causes.length > 0) lines.push(`causes : ${outcome.causes.join(", ")}`);
  if (outcome.failedTests.length > 0) lines.push(`en échec : ${outcome.failedTests.join(" ; ")}`);
  if (outcome.verdict !== "passed") lines.push("", relevantOutput(outcome.output));
  return lines.join("\n");
}

/** Garde les blocs d'échec et retire le bruit des tests réussis. */
function relevantOutput(output: string, maxChars = 4_000): string {
  const start = output.search(/^\s*not ok /m);
  const useful = start === -1 ? output : output.slice(start);
  return useful.length <= maxChars ? useful : `${useful.slice(0, maxChars)}\n[sortie tronquée]`;
}
