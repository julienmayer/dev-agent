import { DockerSandbox } from "../src/sandbox/docker.ts";
import { buildCandidate, PERCENT_CANDIDATES, PERCENT_TASK, type KnownCandidate } from "./candidates.ts";
import { TASKS, type EvalTask } from "./tasks.ts";
import { verifyCandidate } from "./verifier.ts";

/** Vérifie le vérificateur : cinq candidats connus, puis l'échec initial et la référence de chaque tâche. */
const sandbox = new DockerSandbox();
let mismatches = 0;

interface Trial {
  label: string;
  task: EvalTask;
  candidate: Parameters<typeof buildCandidate>[1];
  expected: KnownCandidate["expected"];
}

const trials: Trial[] = [
  ...PERCENT_CANDIDATES.map(({ name, expected, ...candidate }) => ({
    label: name,
    task: PERCENT_TASK,
    candidate,
    expected,
  })),
  ...TASKS.flatMap((task): Trial[] => [
    { label: `${task.id} : état initial`, task, candidate: { edits: [] }, expected: ["behaviour"] },
    { label: `${task.id} : référence`, task, candidate: { edits: task.reference }, expected: "resolved" },
  ]),
];

async function judge({ label, task, candidate, expected }: Trial): Promise<string> {
  const { base, changes } = buildCandidate(task, candidate);
  const { verdict, failures, detail = "" } = await verifyCandidate(sandbox, task, base, changes);
  const codes = new Set(failures.map((f) => f.code));
  const correct =
    expected === "resolved"
      ? verdict === "resolved"
      : verdict === "unresolved" && expected.every((code) => codes.has(code));
  if (!correct) mismatches++;
  return `${correct ? "conforme" : "ÉCART   "}  ${label.padEnd(40)} ${verdict}${codes.size > 0 ? ` (${[...codes].join(", ")})` : ""} ${detail}`.trimEnd();
}

const PARALLEL = 4;
try {
  for (let i = 0; i < trials.length; i += PARALLEL) {
    for (const line of await Promise.all(trials.slice(i, i + PARALLEL).map(judge))) console.log(line);
  }
} finally {
  sandbox.close();
}
process.exitCode = mismatches === 0 ? 0 : 1;
