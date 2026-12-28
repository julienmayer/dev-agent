import { describe, expect, test } from "vitest";
import type { CheckOutcome, TestCounts } from "../src/checks.ts";
import { assess, type VerificationInput } from "../src/engine/verification.ts";
import type { FileChange } from "../src/workspace/diff.ts";
import { contract } from "./support/session.ts";

const PATH = "src/prix.js";
const before = "export function prix(x) {\n  return x;\n}\n";
const after = "export function prix(x) {\n  return x + 1;\n}\n";

function check(overrides: Partial<CheckOutcome> = {}, counts: Partial<TestCounts> = {}): CheckOutcome {
  return {
    verdict: "passed",
    image: "image",
    exitCode: 0,
    end: "exited",
    durationMs: 1,
    tests: { total: 3, passed: 3, failed: 0, skipped: 0, ...counts },
    failedTests: [],
    causes: [],
    output: "",
    truncated: false,
    ...overrides,
  };
}

const byPath = (content: string) => new Map([[PATH, content]]);
const forTest = (outcome: CheckOutcome) => new Map([["test", outcome]]);

const change = (path: string, kind: FileChange["kind"] = "modified"): FileChange => ({
  path,
  kind,
  patch: "",
});

function input(overrides: Partial<VerificationInput> = {}): VerificationInput {
  return {
    contract: contract(),
    changes: [change(PATH)],
    committed: byPath(before),
    base: byPath(before),
    candidate: byPath(after),
    baseline: forTest(check()),
    final: forTest(check()),
    ...overrides,
  };
}

const problems = (overrides: Partial<VerificationInput>) => assess(input(overrides)).problems;

test("une modification dont les contrôles passent est acceptée sans réserve", () => {
  expect(assess(input())).toEqual({ problems: [], warnings: [] });
});

describe("contrôles", () => {
  test("sans modification, rien n'est vérifié", () => {
    expect(problems({ changes: [] })).toMatchObject([{ code: "no_change", actionable: true }]);
  });

  test("un contrôle absent ne peut pas être corrigé par le modèle", () => {
    expect(problems({ final: new Map() })).toMatchObject([{ code: "check_missing", actionable: false }]);
  });

  test("un contrôle indisponible n'est ni un succès ni un défaut du code", () => {
    const final = forTest(check({ verdict: "unavailable", output: "Docker absent" }));
    expect(problems({ final })).toEqual([
      { code: "check_unavailable", message: "contrôle test non vérifié : Docker absent", actionable: false },
    ]);
  });

  test("un échec distingue la régression du défaut déjà présent", () => {
    const baseline = forTest(check({ verdict: "failed", failedTests: ["ancien"] }));
    const final = forTest(check({ verdict: "failed", failedTests: ["ancien", "nouveau"] }));
    expect(problems({ baseline, final })).toEqual([
      {
        code: "check_failed",
        message: "contrôle test : failed (régressions : nouveau. échecs déjà présents au départ : ancien)",
        actionable: true,
      },
    ]);
  });

  test("un échec sans test nommé reste un échec, même sans mesure de départ", () => {
    const final = forTest(check({ verdict: "timeout" }));
    expect(problems({ baseline: new Map(), final })).toMatchObject([{ message: "contrôle test : timeout" }]);
  });
});

describe("suite affaiblie", () => {
  test("un test retiré est signalé", () => {
    expect(problems({ final: forTest(check({}, { total: 2 })) })).toEqual([
      { code: "tests_removed", message: "test : 2 tests exécutés contre 3 au départ", actionable: true },
    ]);
  });

  test("un test ignoré est signalé", () => {
    expect(problems({ final: forTest(check({}, { skipped: 1 })) })).toMatchObject([
      { code: "tests_skipped", actionable: true },
    ]);
  });

  test("des tests ajoutés, ou un comptage indisponible, ne posent pas de problème", () => {
    expect(problems({ final: forTest(check({}, { total: 4 })) })).toEqual([]);
    expect(problems({ final: forTest(check({ tests: null })) })).toEqual([]);
    expect(problems({ baseline: new Map() })).toEqual([]);
  });
});

describe("API publique", () => {
  const preserved = contract({ preserveApi: true });
  const renamed = byPath("export function tarif(x) {\n  return x;\n}\n");

  test("un export renommé ou supprimé est refusé s'il fallait préserver l'API", () => {
    const [problem, ...others] = problems({ contract: preserved, candidate: renamed });
    expect(problem).toMatchObject({ code: "api_changed", actionable: true });
    expect(problem!.message).toMatch(/^API publique modifiée dans src\/prix\.js : .*prix/);
    expect(others).toEqual([]);
    expect(problems({ contract: preserved, candidate: new Map() })).toMatchObject([{ code: "api_changed" }]);
  });

  test("le corps peut changer, et l'API aussi si rien ne l'interdit", () => {
    expect(problems({ contract: preserved })).toEqual([]);
    expect(problems({ candidate: renamed })).toEqual([]);
  });

  test("un nouveau fichier ou un fichier qui n'est pas du code n'a pas d'API à préserver", () => {
    const added = [change(PATH, "added")];
    expect(problems({ contract: preserved, changes: added, candidate: renamed })).toEqual([]);
    const notes = [change("notes.md")];
    const base = new Map([["notes.md", "export function prix(x) {}\n"]]);
    expect(problems({ contract: preserved, changes: notes, base, candidate: new Map() })).toEqual([]);
  });
});

describe("travail humain", () => {
  const local = byPath(`// à garder\n\n${before}`);

  test("prévient quand l'agent efface une ligne ajoutée localement", () => {
    expect(assess(input({ base: local })).warnings).toEqual([
      `ligne ajoutée localement et modifiée par l'agent dans ${PATH} : // à garder`,
    ]);
    expect(assess(input({ base: local, candidate: new Map() })).warnings).toHaveLength(1);
  });

  test("ne dit rien si la ligne est conservée, ou si elle était déjà committée", () => {
    expect(assess(input({ base: local, candidate: byPath(`// à garder\n${after}`) })).warnings).toEqual([]);
    expect(assess(input({ base: local, committed: local })).warnings).toEqual([]);
  });

  test("ne sait rien dire d'un fichier non suivi ou créé par l'agent", () => {
    expect(assess(input({ base: local, committed: new Map() })).warnings).toEqual([]);
    expect(assess(input({ base: new Map(), committed: new Map() })).warnings).toEqual([]);
  });
});
