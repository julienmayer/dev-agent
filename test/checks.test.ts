import { describe, expect, test } from "vitest";
import { BUILTIN_PROFILES, checkProfileSchema, interpret, parseTap, runCheck } from "../src/checks.ts";
import { BoundedOutput, type SandboxResult } from "../src/sandbox/sandbox.ts";
import { FakeSandbox } from "./support/sandbox.ts";

const summary = (total: number, pass: number, fail: number, skipped = 0) =>
  `\n# tests ${total}\n# suites 0\n# pass ${pass}\n# fail ${fail}\n# cancelled 0\n# skipped ${skipped}\n# todo 0\n# duration_ms 12.5\n`;
const exited = (exitCode: number, stdout: string, stderr = ""): SandboxResult => ({
  end: "exited",
  exitCode,
  stdout,
  stderr,
  truncated: false,
  durationMs: 1,
});
const profile = BUILTIN_PROFILES["test"]!;

describe("interprétation des contrôles", () => {
  test("un faux résumé imprimé par un test ne remplace pas le vrai", () => {
    const report = parseTap(`TAP version 13${summary(99, 99, 0)}not ok 1 - vrai échec${summary(1, 0, 1)}`);
    expect(report).toMatchObject({ counts: { total: 1, failed: 1 }, failedTests: ["vrai échec"] });
  });

  test("aucun test exécuté n'est pas un succès", () => {
    expect(interpret(profile, exited(0, summary(0, 0, 0))).verdict).toBe("no_tests");
    expect(interpret(profile, exited(0, `ok 1 - test/vide.test.js${summary(1, 1, 0)}`)).verdict).toBe(
      "no_tests",
    );
    expect(interpret(profile, exited(0, summary(1, 0, 0, 1))).verdict).toBe("no_tests");
  });

  test("un message de succès sans résumé ne suffit pas", () => {
    expect(interpret(profile, exited(0, "tous les tests passent")).verdict).toBe("infrastructure_error");
  });

  test("distingue assertion et dépendance absente", () => {
    expect(
      interpret(profile, exited(1, `not ok 1 - x\n code: 'ERR_ASSERTION'${summary(1, 0, 1)}`)).causes,
    ).toEqual(["assertion"]);
    expect(
      interpret(profile, exited(1, "", "Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'x'")).causes,
    ).toEqual(["missing_dependency"]);
  });

  test.each([
    ["timeout", "timeout"],
    ["cancelled", "cancelled"],
    ["out_of_memory", "infrastructure_error"],
  ] as const)("une fin %s n'est jamais un succès", (end, verdict) =>
    expect(interpret(profile, { ...exited(0, summary(1, 1, 0)), end }).verdict).toBe(verdict),
  );
});

describe("exécution", () => {
  const files = new Map([["test/a.test.js", { content: Buffer.from(""), executable: false }]]);
  const run = (targets: string[], sandbox = new FakeSandbox()) =>
    runCheck(sandbox, { name: "n", profile, targets, files, signal: new AbortController().signal });

  test.each([["--eval=1"], ["test/absent.test.js"], ["package.json"]])(
    "refuse la cible %s",
    async (target) => {
      await expect(run([target])).rejects.toThrow(/cible/);
    },
  );

  test("sans isolation, le contrôle est indisponible et rien n'est lancé", async () => {
    const sandbox = new FakeSandbox();
    sandbox.unavailable = "démon arrêté";
    expect(await run([], sandbox)).toMatchObject({ verdict: "unavailable", output: "démon arrêté" });
    expect(sandbox.runs).toHaveLength(0);
  });
});

test("un profil doit épingler son image", () => {
  expect(
    checkProfileSchema.safeParse({ kind: "test", image: "node:latest", argv: ["x"], parser: "exit-code" })
      .success,
  ).toBe(false);
});

test("la sortie bornée garde le début et la fin", () => {
  const output = new BoundedOutput(3, 3);
  for (const c of "abcdefghij") output.push(Buffer.from(c));
  expect(output.toString()).toMatch(/^abc\n.*4 octets omis.*\nhij$/s);
  const headOnly = new BoundedOutput(2, 0);
  headOnly.push(Buffer.from("abcdef"));
  expect(headOnly.toString()).toMatch(/^ab\n\[… 4 octets omis …\]\n$/);
});
