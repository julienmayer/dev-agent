import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { Checkpoint } from "../src/engine/runtime.ts";
import { AgentError } from "../src/errors.ts";
import { DEFAULT_LIMITS } from "../src/state.ts";
import { Store } from "../src/store.ts";
import { harness } from "./support/harness.ts";
import { git, repository, temporaryDirectory } from "./support/repository.ts";
import { tapResult } from "./support/sandbox.ts";
import { contract } from "./support/session.ts";

const POINTS: Checkpoint[] = ["before_intent", "after_intent", "after_effect", "after_receipt"];

function scenario() {
  const repo = repository({ "a.js": "un\n", "a.test.js": "test\n" });
  const directory = temporaryDirectory();
  const database = join(directory, "etat.db");
  const effects = join(directory, "effets.log");
  writeFileSync(effects, "");
  return {
    repo,
    effects: () => readFileSync(effects, "utf8").trim().split("\n").filter(Boolean),
    child: (tool: string, point: string, phase = "drive") =>
      spawnSync(
        process.execPath,
        [
          "--disable-warning=ExperimentalWarning",
          join(import.meta.dirname, "support/crash-child.ts"),
          database,
          repo,
          effects,
          tool,
          point,
          phase,
        ],
        { encoding: "utf8" },
      ),
    inspect: <T>(read: (store: Store) => T): T => {
      const store = new Store(database);
      try {
        return read(store);
      } finally {
        store.close();
      }
    },
  };
}

describe("reprise après arrêt brutal", () => {
  test.each(POINTS)("une édition coupée au point %s existe une seule fois", (point) => {
    const s = scenario();
    expect(s.child("edit_file", point).signal).toBe("SIGKILL");
    const resumed = s.child("aucun", "aucun");
    expect(resumed.stderr).toBe("");
    expect(JSON.parse(resumed.stdout)).toMatchObject({ status: "succeeded", revision: 1 });
    s.inspect((store) => {
      const { id } = store.sessions()[0]!;
      expect(store.blob(store.tree(id, 1)["a.js"]!.hash).toString()).toBe("deux\n");
      expect(store.events(id).filter((e) => e.type === "revision.created")).toHaveLength(1);
      expect(store.messages(id).filter((m) => m.role === "tool")).toHaveLength(3);
    });
  });

  test.each([
    ["before_intent", 1],
    ["after_intent", 1],
    ["after_effect", 2],
    ["after_receipt", 1],
  ] as const)("un contrôle coupé au point %s laisse un seul reçu", (point, launches) => {
    const s = scenario();
    // Le contrôle ciblé est le deuxième : le contrôle initial porte le même nom d'outil.
    expect(s.child("read_file", "after_receipt").signal).toBe("SIGKILL");
    const before = s.effects().length;
    expect(s.child("run_check", point).signal).toBe("SIGKILL");
    expect(JSON.parse(s.child("aucun", "aucun").stdout)).toMatchObject({ status: "succeeded" });
    const names = s.effects().slice(before);
    const targeted = names.filter((name) => name === names[0]);
    // Un contrôle est sans effet durable : le relancer après une issue inconnue est sûr.
    expect(targeted).toHaveLength(launches);
    s.inspect((store) =>
      expect(store.evidence(store.sessions()[0]!.id).filter((e) => e.targets.length > 0)).toHaveLength(1),
    );
  });

  test.each(POINTS)("une application à l'original coupée au point %s n'est faite qu'une fois", (point) => {
    const s = scenario();
    expect(JSON.parse(s.child("aucun", "aucun").stdout)).toMatchObject({ status: "succeeded" });
    expect(s.child("apply_original", point, "apply").signal).toBe("SIGKILL");
    const target = join(s.repo, "a.js");
    const written = readFileSync(target, "utf8") === "deux\n";
    expect(written).toBe(point === "after_effect" || point === "after_receipt");
    const stamp = written
      ? spawnSync("stat", ["-c", "%i %Y", target], { encoding: "utf8" }).stdout
      : undefined;

    expect(JSON.parse(s.child("aucun", "aucun", "apply").stdout)).toMatchObject({ status: "ok" });
    expect(readFileSync(target, "utf8")).toBe("deux\n");
    if (stamp) expect(spawnSync("stat", ["-c", "%i %Y", target], { encoding: "utf8" }).stdout).toBe(stamp);
    expect(git(s.repo, "status", "--porcelain")).toBe(" M a.js\n");
    s.inspect((store) => {
      const applied = store.events(store.sessions()[0]!.id).filter((e) => e.type === "original.applied");
      expect(applied.length).toBeGreaterThanOrEqual(1);
    });
  });

  test("une génération coupée est comptée comme usage inconnu, puis relancée", async () => {
    const root = repository({ "a.js": "un" });
    const first = harness(root, []);
    const { id } = first.store.createSession({
      repoPath: root,
      contract: contract({ kind: "question" }),
      config: { model: "scripted:test", limits: DEFAULT_LIMITS, repoMap: false, head: null, excluded: [] },
      files: new Map(),
    });
    first.store.append(id, {
      type: "generation.reserved",
      turn: 1,
      attempt: 1,
      inputTokens: 100,
      costUsd: 0.25,
    });
    first.store.updateUsage(id, (u) => void (u.reservedUsd = 0.25));
    const second = harness(root, [{ text: "réponse" }], { store: first.store });
    expect(await second.engine.drive(id, new AbortController().signal)).toMatchObject({
      status: "succeeded",
      usage: { unknownGenerations: 1, reservedUsd: 0, costUsd: 0.25 },
    });
  });

  test("si l'absence du conteneur ne peut être prouvée, la session reste en réconciliation", async () => {
    const root = repository({ "a.js": "un", "a.test.js": "" });
    const h = harness(root, []);
    const signal = new AbortController().signal;
    const session = await h.engine.create(
      { repoPath: root, contract: contract(), limits: DEFAULT_LIMITS, repoMap: false },
      signal,
    );
    const action = h.store.addAction({
      sessionId: session.id,
      turn: 0,
      callId: null,
      tool: "run_check",
      arguments: { profile: "test", targets: [] },
      revision: 0,
    });
    h.store.markIntent(action.id, 0);
    h.sandbox.remove = async () => {
      throw new AgentError("sandbox_unknown", "état inconnu", "unknown");
    };
    expect((await h.engine.drive(session.id, signal)).status).toBe("reconciling");
    expect(h.sandbox.runs).toHaveLength(0);
  });

  test("un contrôle à l'issue inconnue ne reçoit pas de reçu, puis la reprise le relance", async () => {
    const h = harness(repository({ "a.js": "un", "a.test.js": "" }), []);
    h.sandbox.verdict = () => {
      throw new AgentError("sandbox_unknown", "issue inconnue", "unknown");
    };
    const { id, status } = await h.run();
    expect(status).toBe("reconciling");
    expect(h.store.actions(id)).toMatchObject([{ tool: "run_check", status: "intent", outcome: null }]);

    h.sandbox.verdict = () => tapResult({ passed: ["ok"] });
    await h.engine.drive(id, new AbortController().signal);
    expect(h.sandbox.removed).toEqual([h.sandbox.runs[0]!.name]);
    expect(h.store.actions(id)[0]).toMatchObject({ attempt: 2, outcome: { status: "ok" } });
  });

  test("une action interrompue trop de fois est abandonnée sans nouvel essai", async () => {
    const h = harness(repository({ "a.js": "un", "a.test.js": "" }), []);
    let launches = 0;
    h.sandbox.verdict = () => {
      launches++;
      throw new AgentError("sandbox_unknown", "issue inconnue", "unknown");
    };
    const { id } = await h.run();
    const { maxAttempts } = DEFAULT_LIMITS;
    for (let i = 0; i < maxAttempts; i++) await h.engine.drive(id, new AbortController().signal);
    expect(launches).toBe(maxAttempts);
    expect(h.store.actions(id)[0]!.outcome).toMatchObject({ code: "too_many_attempts" });
  });
});
