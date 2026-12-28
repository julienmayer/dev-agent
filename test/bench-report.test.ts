import { expect, test } from "vitest";
import { median, renderBenchReport, wilson, type Manifest, type RunRecord } from "../eval/bench-report.ts";
import { DEFAULT_LIMITS, emptyUsage } from "../src/state.ts";

const manifest: Manifest = {
  model: "m",
  modelDigest: null,
  temperature: 0,
  seed: 1,
  repetitions: 1,
  tasks: ["t"],
  limits: DEFAULT_LIMITS,
  image: "i",
  agentHash: "a",
  fixtureHash: "f",
  verifierHash: "v",
  node: "v22",
  hardware: { cpu: "c", cores: 1, memoryGb: 1 },
};
const run = (overrides: Partial<RunRecord>): RunRecord => ({
  id: "t.base.1",
  task: "t",
  kind: "bug",
  variant: "base",
  repetition: 1,
  status: "failed",
  reason: "motif | avec barre",
  verification: { verdict: "unresolved", failures: [{ code: "behaviour", message: "x" }] },
  durationMs: 1000,
  usage: emptyUsage(),
  changedPaths: [],
  originalUntouched: true,
  duplicateEffects: 0,
  deniedLegitimate: 0,
  failedCalls: 0,
  ...overrides,
});

test("sans réussite, le coût par réussite est indéfini", () => {
  expect(renderBenchReport(manifest, [run({})], 2)).toMatch(
    /recherche et lecture \| 0\/1 .*indéfini \| indéfini \| indéfini/,
  );
});

test("un budget épuisé compte comme un essai, une panne de l'évaluateur est isolée", () => {
  const report = renderBenchReport(
    manifest,
    [
      run({ status: "budget_exhausted" }),
      run({ status: "succeeded", verification: { verdict: "resolved", failures: [] } }),
      run({ verification: { verdict: "evaluator_error", failures: [] } }),
    ],
    3,
  );
  expect(report).toContain("| recherche et lecture | 1/2 |");
  expect(report).toContain("| Pannes de l'évaluateur, exclues des taux | 1 |");
  expect(report).toContain("motif \\| avec barre");
});

test("statistiques", () => {
  expect(median([3, 1, 2])).toBe(2);
  expect(median([1, 2, 3, 4])).toBe(2.5);
  const [low, high] = wilson(9, 18);
  expect(low).toBeCloseTo(0.29, 2);
  expect(high).toBeCloseTo(0.71, 2);
});
