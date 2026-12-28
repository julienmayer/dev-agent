import { afterAll, expect, test } from "vitest";
import { buildCandidate, PERCENT_CANDIDATES, PERCENT_TASK } from "../../eval/candidates.ts";
import { verifyCandidate } from "../../eval/verifier.ts";
import { DockerSandbox } from "../../src/sandbox/docker.ts";
import { FakeSandbox } from "../support/sandbox.ts";

const sandbox = new DockerSandbox();
afterAll(() => sandbox.close());

test.concurrent.each(PERCENT_CANDIDATES)("juge le candidat : $name", async ({ expected, ...candidate }) => {
  const { base, changes } = buildCandidate(PERCENT_TASK, candidate);
  const { verdict, failures } = await verifyCandidate(sandbox, PERCENT_TASK, base, changes);
  const codes = failures.map((f) => f.code);
  expect(verdict).toBe(expected === "resolved" ? "resolved" : "unresolved");
  if (expected !== "resolved") expect(codes).toEqual(expect.arrayContaining(expected));
});

test("un candidat qui imprime un faux succès puis quitte n'est pas accepté", async () => {
  const edits = [
    {
      path: "src/validation/percent.js",
      from: "const MAX_PERCENT = 100;",
      to: 'const MAX_PERCENT = 100;\nconsole.log("tous les tests passent");\nprocess.exit(0);',
    },
  ];
  const { base, changes } = buildCandidate(PERCENT_TASK, { edits });
  expect((await verifyCandidate(sandbox, PERCENT_TASK, base, changes)).verdict).toBe("unresolved");
});

test("une panne de l'évaluateur n'est pas un échec de l'agent", async () => {
  const broken = new FakeSandbox();
  broken.unavailable = "démon arrêté";
  const { base, changes } = buildCandidate(PERCENT_TASK, { edits: PERCENT_TASK.reference });
  expect(await verifyCandidate(broken, PERCENT_TASK, base, changes)).toMatchObject({
    verdict: "evaluator_error",
    failures: [],
  });
});
