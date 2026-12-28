import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Candidate } from "../src/candidate.ts";
import { BUILTIN_PROFILES } from "../src/checks.ts";
import { buildContext } from "../src/engine/context.ts";
import { Engine } from "../src/engine/engine.ts";
import { systemPrompt } from "../src/engine/prompt.ts";
import { callStep, observedVersion, ScriptedModel, type Step } from "../src/models/scripted.ts";
import type { Sandbox } from "../src/sandbox/sandbox.ts";
import { DEFAULT_LIMITS } from "../src/state.ts";
import { Store } from "../src/store.ts";
import { toolsFor } from "../src/tools/index.ts";
import { createTaskRepository, TASKS } from "./tasks.ts";

/**
 * Mesure déterministe : quels faits restent visibles du modèle quand la fenêtre rétrécit,
 * avec et sans synthèse des tours retirés ? Ne mesure pas l'effet sur la réussite des tâches.
 */
const EXPLORED = [
  "src/index.js",
  "src/orders/order.js",
  "src/orders/pagination.js",
  "src/pricing/discount.js",
  "src/pricing/shipping.js",
  "src/inventory/stock.js",
  "src/text/slug.js",
  "docs/regles-metier.md",
  "test/pricing.test.js",
  "test/orders.test.js",
];
const PERCENT = "src/validation/percent.js";
const FAILURE = "accepte zéro";

const steps: Step[] = [
  callStep("read_file", { path: PERCENT }),
  callStep("edit_file", (r: Parameters<typeof observedVersion>[0]) => ({
    path: PERCENT,
    version: observedVersion(r, PERCENT),
    oldText: "value > 0",
    newText: "value >= 0",
  })),
  callStep("run_check", { profile: "test" }),
  ...EXPLORED.map((path) => callStep("read_file", { path }, `Je vérifie ${path}.`)),
  { text: "Fin." },
];

/** Isolation simulée : seule la composition du contexte est mesurée ici. */
const sandbox: Sandbox = {
  unavailableReason: async () => undefined,
  remove: async () => false,
  run: async () => ({
    end: "exited",
    exitCode: 1,
    stderr: "",
    truncated: false,
    durationMs: 1,
    stdout: `TAP version 13\nnot ok 1 - ${FAILURE}\n  ---\n  code: 'ERR_ASSERTION'\n  ...\n# tests 1\n# suites 0\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms 1\n`,
  }),
};

const root = mkdtempSync(join(tmpdir(), "devagent-compaction-"));
const store = new Store(":memory:");
try {
  const task = TASKS[0]!;
  createTaskRepository(root, task);
  const signal = new AbortController().signal;
  const engine = new Engine(
    { store, sandbox, profiles: BUILTIN_PROFILES, approver: async () => "denied" },
    new ScriptedModel(steps),
  );
  const { id } = await engine.create(
    {
      repoPath: root,
      limits: DEFAULT_LIMITS,
      repoMap: false,
      contract: {
        kind: "change",
        objective: task.objective,
        constraints: [],
        granted: ["edit", "check"],
        scope: [],
        protectedPaths: [],
        requiredChecks: ["test"],
        preserveApi: true,
      },
    },
    signal,
  );
  await engine.drive(id, signal);
  const session = store.session(id);
  const candidate = new Candidate(store, id);
  const history = store.messages(id).slice(0, steps.length * 2 - 2);

  const rows = [4_100, 4_500, 5_500].flatMap((contextTokens) =>
    [true, false].map((summarize) => {
      const { messages, tokens, droppedGroups } = buildContext({
        system: systemPrompt(session, ["test"]),
        opening: task.objective,
        history,
        tools: [...toolsFor(session).values()].map((t) => t.definition),
        contextTokens,
        outputTokens: 500,
        actions: store.actions(id),
        tree: candidate.tree,
        evidence: store.evidence(id),
        revision: session.revision,
        summarize,
      });
      const visible = JSON.stringify(messages);
      return {
        contextTokens,
        summarize,
        tokens,
        droppedGroups,
        apiConstraint: visible.includes("Ne pas modifier l'API publique"),
        editKnown:
          visible.includes("nouvelle version") || visible.includes(`edit_file {\\"path\\":\\"${PERCENT}`),
        failureKnown: visible.includes(FAILURE),
        exploredKnown: `${EXPLORED.filter((path) => visible.includes(path)).length}/${EXPLORED.length}`,
      };
    }),
  );
  console.table(rows);
  const out = join(import.meta.dirname, "results");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "compaction.json"), `${JSON.stringify(rows, null, 2)}\n`);
} finally {
  store.close();
  rmSync(root, { recursive: true, force: true });
}
