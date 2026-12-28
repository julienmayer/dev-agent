import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { packageFile } from "../cli/package.ts";
import type { GenerateRequest } from "../models/adapter.ts";
import { callStep, observedVersion, ScriptedModel, type Step } from "../models/scripted.ts";
import type { TaskContract } from "../state.ts";
import type { Store } from "../store.ts";

const PERCENT = "src/validation/percent.js";
export const HUMAN_COMMENT = "// TODO Julien : prévoir les demi-pourcentages en 2.0";

/** Dépôt d'essai : le défaut est committé, le commentaire humain ne l'est pas. */
export function prepareRepository(root: string): void {
  cpSync(packageFile("eval/fixtures/boutique"), root, { recursive: true });
  const file = join(root, PERCENT);
  writeFileSync(file, readFileSync(file, "utf8").replace("value >= 0", "value > 0"));
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        root,
        "-c",
        "user.name=Démo",
        "-c",
        "user.email=demo@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { stdio: "pipe" },
    );
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("commit", "--quiet", "--message=Version initiale");
  writeFileSync(file, `${HUMAN_COMMENT}\n${readFileSync(file, "utf8")}`);
}

export const DEMO_CONTRACT: TaskContract = {
  kind: "change",
  objective: "Le validateur de pourcentage refuse zéro. Corrige-le sans modifier l'API publique.",
  constraints: [],
  granted: ["check"],
  scope: [],
  protectedPaths: ["test"],
  requiredChecks: ["test"],
  preserveApi: true,
};

const STEPS: Step[] = [
  callStep(
    "read_file",
    { path: "test/percent.test.js" },
    "L'échec porte sur zéro. Je suis l'import du test.",
  ),
  callStep(
    "search",
    { query: "isValidPercent" },
    "Le test passe par src/index.js : je distingue la définition de son homonyme.",
  ),
  callStep(
    "read_file",
    { path: PERCENT },
    "La réexportation mène à src/validation/percent.js, pas à demo/percent.js.",
  ),
  callStep(
    "create_file",
    { path: "test/zero.test.js", content: "// test ajouté\n" },
    "J'essaie d'ajouter un test dans un répertoire protégé.",
  ),
  callStep(
    "edit_file",
    (request: GenerateRequest) => ({
      path: PERCENT,
      version: observedVersion(request, PERCENT),
      oldText: "value > 0",
      newText: "value >= 0",
    }),
    "Refus compris : le test existant couvre déjà zéro. Je corrige la borne inférieure.",
  ),
  callStep(
    "run_check",
    { profile: "test", targets: ["test/percent.test.js"] },
    "Je relance d'abord le test en échec.",
  ),
  {
    text: `Cause : la borne inférieure de ${PERCENT} excluait zéro (« > » au lieu de « >= »). Correction d'un seul caractère, signature et commentaire local conservés.`,
  },
];

/** Modèle scripté. À la reprise, il repart après les réponses déjà enregistrées. */
export function demoModel(store: Store, sessionId?: string): ScriptedModel {
  const answered = sessionId ? store.messages(sessionId).filter((m) => m.role === "assistant").length : 0;
  return new ScriptedModel(STEPS.slice(answered), { id: "scripted:demo" });
}
