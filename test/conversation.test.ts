import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { applyToOriginal } from "../src/engine/apply.ts";
import { buildContext } from "../src/engine/context.ts";
import { addRequest } from "../src/engine/exchange.ts";
import { ModelError } from "../src/models/adapter.ts";
import { callStep, observedVersion, type Step } from "../src/models/scripted.ts";
import { DEFAULT_LIMITS, type Limits, type TaskContract } from "../src/state.ts";
import { answering, harness, type Harness } from "./support/harness.ts";
import { repository } from "./support/repository.ts";
import { tapResult } from "./support/sandbox.ts";

const signal = new AbortController().signal;
const chat: Partial<TaskContract> = {
  kind: "chat",
  requiredChecks: [],
  granted: ["edit", "check", "command"],
};
const write = (path: string, content: string): Step => callStep("create_file", { path, content });
const replace = (oldText: string, newText: string): Step =>
  callStep("edit_file", (r: Parameters<typeof observedVersion>[0]) => ({
    path: "a.txt",
    version: observedVersion(r, "a.txt"),
    oldText,
    newText,
  }));
const read = callStep("read_file", { path: "a.txt" });

async function follow(h: Harness, id: string, text: string, limits: Limits = DEFAULT_LIMITS) {
  addRequest(h.store, id, text, limits);
  return h.engine.drive(id, signal);
}

describe("conversation", () => {
  test("rend la main après chaque réponse et garde les échanges précédents", async () => {
    const h = harness(repository({ "a.txt": "un\n" }), [{ text: "Bonjour." }, { text: "Oui." }]);
    const { id, status } = await h.run({ ...chat, objective: "Salut" });
    expect(status).toBe("awaiting_user");
    expect((await follow(h, id, "Tu te souviens ?")).status).toBe("awaiting_user");
    const contents = h.model.requests[1]!.messages.map((message) => message.content);
    expect(contents.slice(-2)).toEqual(["Bonjour.", "Tu te souviens ?"]);
  });

  test("crée puis corrige au message suivant, et n'applique ensuite que la différence", async () => {
    const root = repository({ "a.txt": "un\n" });
    const h = harness(
      root,
      [read, replace("un", "deux"), { text: "Fait." }, read, replace("deux", "trois"), { text: "Refait." }],
      { approver: answering("granted").approver },
    );
    const { id } = await h.run(chat);
    expect(await applyToOriginal(h.deps, id, signal)).toMatchObject({ status: "ok" });
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("deux\n");
    await follow(h, id, "Plutôt trois");
    expect(await applyToOriginal(h.deps, id, signal)).toMatchObject({ status: "ok" });
    expect(readFileSync(join(root, "a.txt"), "utf8")).toBe("trois\n");
  });

  test("les limites de tours valent pour chaque message", async () => {
    const h = harness(repository({ "a.txt": "un\n" }), [read, { text: "Un." }, read, { text: "Encore un." }]);
    const limits = { ...DEFAULT_LIMITS, maxTurns: 2 };
    const { id } = await h.run(chat, limits);
    expect(await follow(h, id, "Relis", limits)).toMatchObject({ reason: "réponse fournie" });
  });

  test("un échec du modèle ne ferme pas la conversation", async () => {
    const broken: Step = () => {
      throw new ModelError("panne", "serveur arrêté", { retryable: false, usageUnknown: false });
    };
    const h = harness(repository({ "a.txt": "un\n" }), [broken, { text: "De retour." }]);
    const first = await h.run(chat);
    expect(first).toMatchObject({
      status: "awaiting_user",
      reason: expect.stringContaining("serveur arrêté"),
    });
    expect(await follow(h, first.id, "Réessaie")).toMatchObject({ reason: "réponse fournie" });
  });

  test("refuse de conclure sur un contrôle exigé qui échoue", async () => {
    const h = harness(repository({ "a.txt": "un\n" }), [read, replace("un", "deux"), { text: "Fait." }]);
    h.sandbox.verdict = (seen) =>
      seen.get("a.txt") === "un\n" ? tapResult({ passed: ["x"] }) : tapResult({ failed: ["x"] });
    const { reason } = await h.run({ ...chat, requiredChecks: ["test"] });
    expect(reason).toContain("aucune conclusion acceptable");
  });

  test("un refus vaut jusqu'à la demande suivante de la personne", async () => {
    const { approver, requests } = answering("denied");
    const again = write("b.txt", "x\n");
    const h = harness(
      repository({ "a.txt": "un\n" }),
      [again, again, { text: "Refusé." }, again, { text: "Refusé." }],
      { approver },
    );
    const { id } = await h.run({ ...chat, granted: [] });
    expect(requests).toHaveLength(1);
    await follow(h, id, "Finalement, vas-y");
    expect(requests).toHaveLength(2);
  });

  test("demande un accord avant une commande hors mandat", async () => {
    const { approver, requests } = answering("denied");
    const h = harness(
      repository({ "a.txt": "un\n" }),
      [callStep("run_command", { command: "make" }), { text: "Refusé." }],
      { approver },
    );
    await h.run({ ...chat, granted: ["edit"] });
    expect(requests[0]).toContain("commande : make");
    expect(h.sandbox.runs).toHaveLength(0);
  });

  test("les tours retirés laissent la demande en cours, les précédentes et le plan", async () => {
    const plan = callStep("update_plan", { steps: [{ title: "écrire le module", state: "doing" }] });
    const h = harness(repository({ "a.txt": "un\n" }), [
      { text: "D'accord." },
      plan,
      ...Array.from({ length: 6 }, (_, i) => write(`f${i}.txt`, "mot ".repeat(600))),
      { text: "Fini." },
    ]);
    const { id } = await h.run(chat);
    await follow(h, id, "Écris six fichiers en gardant le nom PIVOT");
    const context = buildContext({
      system: "règles",
      opening: "objectif",
      history: h.store.messages(id),
      tools: [],
      contextTokens: 4_000,
      outputTokens: 500,
      actions: h.store.actions(id),
      tree: h.store.tree(id, 6),
      evidence: [],
      revision: 6,
    });
    expect(context.droppedGroups).toBeGreaterThan(3);
    const texts = context.messages.map((message) => message.content);
    expect(texts).toContain("Écris six fichiers en gardant le nom PIVOT");
    expect(texts[2]).toContain("[~] écrire le module");
  });
});
