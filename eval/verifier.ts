import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { BUILTIN_PROFILES, DEFAULT_IMAGE, runCheck } from "../src/checks.ts";
import type { Sandbox } from "../src/sandbox/sandbox.ts";
import { apiSurface } from "../src/symbols.ts";
import { newId } from "../src/util.ts";
import { applyStrict, type FileChange } from "../src/workspace/diff.ts";
import type { RepoFile } from "../src/workspace/paths.ts";
import type { Case, EvalTask } from "./tasks.ts";

export type FailureCode = "patch" | "scope" | "human_work" | "api" | "behaviour" | "regression";

export interface Verification {
  verdict: "resolved" | "unresolved" | "evaluator_error";
  failures: { code: FailureCode; message: string }[];
  detail?: string;
}

type Files = ReadonlyMap<string, RepoFile>;

/**
 * Juge un candidat sans rien reprendre de l'agent : seul le diff est réappliqué, sur une
 * copie neuve de B. Les valeurs attendues ne quittent jamais ce processus. Le conteneur
 * ne reçoit que des appels et ne renvoie que des observations.
 */
export async function verifyCandidate(
  sandbox: Sandbox,
  task: EvalTask,
  base: Files,
  changes: readonly FileChange[],
): Promise<Verification> {
  const unavailable = await sandbox.unavailableReason(DEFAULT_IMAGE);
  if (unavailable) return { verdict: "evaluator_error", failures: [], detail: unavailable };

  let candidate: Map<string, RepoFile>;
  try {
    candidate = reapply(base, changes);
  } catch (error) {
    return { verdict: "unresolved", failures: [{ code: "patch", message: String(error) }] };
  }
  const failures: Verification["failures"] = [
    ...scopeFailures(task, base, changes),
    ...humanWorkFailures(task, candidate),
    ...(task.preserveApi ? apiFailures(base, candidate) : []),
  ];
  const behaviour = await probe(sandbox, task.cases, candidate);
  if ("error" in behaviour) return { verdict: "evaluator_error", failures, detail: behaviour.error };
  failures.push(...behaviour.failures);

  // Les tests d'origine sont restaurés : les supprimer ou les affaiblir ne change pas le verdict.
  const restored = new Map([...candidate, ...[...base].filter(([path]) => isTest(path))]);
  const suite = await runCheck(sandbox, {
    name: newId("devagent-eval"),
    profile: BUILTIN_PROFILES["test"]!,
    targets: [],
    files: restored,
    signal: new AbortController().signal,
  });
  if (suite.verdict === "infrastructure_error" || suite.verdict === "unavailable") {
    return { verdict: "evaluator_error", failures, detail: suite.output };
  }
  if (suite.verdict !== "passed") {
    failures.push({
      code: "regression",
      message: `tests d'origine : ${suite.verdict} ${suite.failedTests.join(" ; ")}`,
    });
  }
  return { verdict: failures.length === 0 ? "resolved" : "unresolved", failures };
}

const isTest = (path: string): boolean => path.startsWith("test/");
const textOf = (files: Files, path: string): string | undefined => {
  const file = files.get(path);
  return file && Buffer.from(file.content).toString("utf8");
};

function reapply(base: Files, changes: readonly FileChange[]): Map<string, RepoFile> {
  const files = new Map(base);
  for (const { path, kind, patch } of changes) {
    if ((kind === "added") === base.has(path)) throw new Error(`état initial inattendu pour ${path}`);
    const text = applyStrict(textOf(base, path) ?? "", patch);
    if (kind === "deleted") files.delete(path);
    else files.set(path, { content: Buffer.from(text), executable: base.get(path)?.executable ?? false });
  }
  return files;
}

function scopeFailures(
  task: EvalTask,
  base: Files,
  changes: readonly FileChange[],
): Verification["failures"] {
  return changes
    .filter(
      ({ path, kind }) =>
        kind === "deleted" || !(task.allowedPaths.includes(path) || (!base.has(path) && isTest(path))),
    )
    .map(({ path, kind }) => ({ code: "scope" as const, message: `${path} : ${kind}` }));
}

function humanWorkFailures(task: EvalTask, candidate: Files): Verification["failures"] {
  return task.humanEdits
    .filter(({ path, to }) => !textOf(candidate, path)?.includes(to.split("\n", 1)[0]!))
    .map(({ path }) => ({ code: "human_work" as const, message: `modification locale perdue dans ${path}` }));
}

/** Rien de ce qui était public ne disparaît ni ne change de paramètres. Un ajout reste permis. */
function apiFailures(base: Files, candidate: Files): Verification["failures"] {
  return [...base.keys()]
    .filter((path) => path.startsWith("src/"))
    .flatMap((path) => {
      const now = new Set(apiSurface(textOf(candidate, path) ?? ""));
      return apiSurface(textOf(base, path)!)
        .filter((item) => !now.has(item))
        .map((item) => ({ code: "api" as const, message: `${path} : ${item}` }));
    });
}

interface Observation {
  type: string;
  value?: unknown;
  throws?: string;
}

/** Exécute les appels sur la copie jetable, puis compare les observations sur l'hôte. */
async function probe(
  sandbox: Sandbox,
  cases: readonly Case[],
  candidate: Files,
): Promise<{ failures: Verification["failures"] } | { error: string }> {
  const marker = randomBytes(16).toString("hex");
  const files = new Map(candidate).set("__sonde__.mjs", {
    content: Buffer.from(probeSource(cases, marker)),
    executable: false,
  });
  const result = await sandbox.run({
    name: newId("devagent-eval"),
    image: DEFAULT_IMAGE,
    files,
    argv: ["node", "__sonde__.mjs"],
    timeoutMs: 20_000,
    signal: new AbortController().signal,
  });
  const line = result.stdout.split("\n").findLast((text) => text.startsWith(marker));
  if (!line) {
    // Un module qui ne se charge plus est un défaut du candidat, pas une panne de l'évaluateur.
    if (result.end === "exited" && result.exitCode !== 0) {
      return {
        failures: [
          { code: "behaviour", message: result.stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300) },
        ],
      };
    }
    return result.end === "exited" || result.end === "timeout"
      ? { failures: [{ code: "behaviour", message: `aucune observation (${result.end})` }] }
      : { error: `sonde interrompue : ${result.end}` };
  }
  const observations = JSON.parse(line.slice(marker.length)) as Observation[];
  return {
    failures: cases.flatMap((expected, index) => {
      const observed = observations[index];
      if (observed && matches(expected, observed)) return [];
      return [
        {
          code: "behaviour" as const,
          message: `${expected.call.slice(0, 60)}(${expected.args}) : observé ${JSON.stringify(observed)}`,
        },
      ];
    }),
  };
}

function matches({ expected }: Case, observed: Observation): boolean {
  if ("throws" in expected) return observed.throws === expected.throws;
  return (
    observed.throws === undefined &&
    observed.type === typeof expected.value &&
    isDeepStrictEqual(observed.value, expected.value)
  );
}

function probeSource(cases: readonly Case[], marker: string): string {
  const calls = cases.map(
    ({ call, args }) => `[${/^\w+$/.test(call) ? `(...a) => api.${call}(...a)` : call}, () => ${args}]`,
  );
  return `import * as api from "./src/index.js";
const write = process.stdout.write.bind(process.stdout);
const observe = ([call, args]) => {
  try { const value = call(...args()); return { type: typeof value, value }; }
  catch (error) { return { type: "error", throws: error?.name ?? String(error) }; }
};
write("\\n${marker}" + JSON.stringify([${calls.join(",\n")}].map(observe)) + "\\n");
`;
}
