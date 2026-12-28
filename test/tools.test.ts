import { describe, expect, test } from "vitest";
import { Candidate } from "../src/candidate.ts";
import { BUILTIN_PROFILES, DEFAULT_IMAGE } from "../src/checks.ts";
import { REDACTED } from "../src/secrets.ts";
import type { TaskContract } from "../src/state.ts";
import { createFile, editFile } from "../src/tools/edit.ts";
import { toolsFor } from "../src/tools/index.ts";
import type { ToolContext } from "../src/tools/tool.ts";
import { FakeSandbox } from "./support/sandbox.ts";
import { newSession } from "./support/session.ts";

function context(files: Record<string, string>, overrides: Partial<TaskContract> = {}): ToolContext {
  const { store, session } = newSession(files, overrides);
  return {
    store,
    session,
    candidate: new Candidate(store, session.id),
    sandbox: new FakeSandbox(),
    profiles: BUILTIN_PROFILES,
    commandImage: DEFAULT_IMAGE,
  };
}

async function use(ctx: ToolContext, name: string, args: unknown): Promise<string> {
  const plan = toolsFor(ctx.session).get(name)!.plan(args, ctx);
  const { outcome, commit } = await plan.run({
    actionId: "a",
    attempt: 1,
    signal: new AbortController().signal,
  });
  commit?.();
  return outcome.content;
}

const version = (ctx: ToolContext, path: string) => ctx.candidate.read(path).hash.slice(0, 12);

describe("commandes libres", () => {
  test("reçoit le candidat à jour et rend code de sortie et sorties", async () => {
    const ctx = context({ "a.js": "un\n" });
    await use(ctx, "create_file", { path: "b.js", content: "deux\n" });
    const sandbox = ctx.sandbox as FakeSandbox;
    sandbox.verdict = () => ({
      end: "exited",
      exitCode: 2,
      stdout: "sortie\n",
      stderr: "alerte\n",
      truncated: false,
      durationMs: 1,
    });
    expect(await use(ctx, "run_command", { command: "make" })).toBe(
      "code de sortie 2\nsortie\n--- stderr ---\nalerte",
    );
    expect(sandbox.runs[0]).toMatchObject({ name: "devagent-a", argv: ["/bin/sh", "-c", "make"] });
    expect(sandbox.runs[0]!.files.get("b.js")).toBe("deux\n");
  });

  test("signale une commande coupée comme une erreur", async () => {
    const ctx = context({ "a.js": "un\n" });
    (ctx.sandbox as FakeSandbox).verdict = () => ({
      end: "timeout",
      exitCode: null,
      stdout: "début",
      stderr: "",
      truncated: false,
      durationMs: 1,
    });
    expect(await use(ctx, "run_command", { command: "sleep 9" })).toContain("arrêtée (timeout)\ndébut");
  });

  test("n'exécute rien sans isolation", async () => {
    const ctx = context({ "a.js": "un\n" });
    const sandbox = ctx.sandbox as FakeSandbox;
    sandbox.unavailable = "Docker absent";
    await expect(use(ctx, "run_command", { command: "ls" })).rejects.toThrow("Docker absent");
    expect(sandbox.runs).toHaveLength(0);
  });
});

describe("suppression", () => {
  test("retire le fichier de la révision suivante seulement", async () => {
    const ctx = context({ "a.js": "un\n", "b.js": "deux\n" });
    expect(await use(ctx, "delete_file", { path: "a.js", version: version(ctx, "a.js") })).toContain(
      "supprimé",
    );
    expect(ctx.candidate.paths).toEqual(["b.js"]);
    expect(Object.keys(ctx.store.tree(ctx.session.id, 0))).toEqual(["a.js", "b.js"]);
  });

  test("exige la version courante", async () => {
    const ctx = context({ "a.js": "un\n" });
    await expect(use(ctx, "delete_file", { path: "a.js", version: "0".repeat(12) })).rejects.toThrow(
      "relire",
    );
    expect(ctx.candidate.paths).toEqual(["a.js"]);
  });
});

test("le plan n'est proposé que dans une conversation", async () => {
  expect(toolsFor(context({ "a.js": "" }).session).has("update_plan")).toBe(false);
  const steps = [
    { title: "lire", state: "done" },
    { title: "écrire", state: "doing" },
    { title: "tester", state: "todo" },
  ];
  expect(await use(context({ "a.js": "" }, { kind: "chat" }), "update_plan", { steps })).toBe(
    "[x] lire\n[~] écrire\n[ ] tester",
  );
});

describe("lecture et recherche", () => {
  test("lit une plage, donne la version et la suite", async () => {
    const ctx = context({ "a.js": "un\ndeux\ntrois\nquatre\n" });
    expect(await use(ctx, "read_file", { path: "a.js", startLine: 2, lineCount: 2 })).toBe(
      `a.js · version ${version(ctx, "a.js")} · lignes 2-3 sur 4\n2| deux\n3| trois\n[suite : startLine=4]`,
    );
  });

  test("un fichier vide est une lecture réussie", async () => {
    expect(await use(context({ vide: "" }), "read_file", { path: "vide" })).toContain("lignes 0-0 sur 0");
  });

  test("cherche littéralement par défaut", async () => {
    const ctx = context({ "a.js": "f(x)\n", "b.js": "fx\n" });
    expect(await use(ctx, "search", { query: "f(x)" })).toBe("a.js:1: f(x)");
    expect(await use(ctx, "search", { query: "f.?x", regex: true })).toBe("a.js:1: f(x)\nb.js:1: fx");
  });

  test("distingue zéro résultat, troncature et erreur", async () => {
    const ctx = context({ "a.js": "x\nx\nx\n" });
    expect(await use(ctx, "search", { query: "absent" })).toContain("zéro résultat");
    expect(await use(ctx, "search", { query: "x", maxResults: 1 })).toContain("[2 résultats non affichés");
    await expect(use(ctx, "search", { query: "(", regex: true })).rejects.toThrow(/recherche impossible/);
  });

  test("une requête commençant par un tiret n'est pas une option", async () => {
    expect(await use(context({ a: "--files\n" }), "search", { query: "--files" })).toBe("a:1: --files");
  });

  test("la carte place le fichier pertinent en tête", async () => {
    const ctx = context({
      "package.json": '{"exports":"./src/index.js"}',
      "src/index.js": 'export * from "./percent.js";\n',
      "src/percent.js": "export function isValidPercent() {}\n",
      "src/slug.js": "export function slugify() {}\n",
    });
    const lines = (await use(ctx, "repo_map", { focus: "isValidPercent refuse zéro" })).split("\n");
    expect(lines[1]).toMatch(/^src\/percent\.js .*: isValidPercent$/);
    expect(lines.find((line) => line.startsWith("src/index.js"))).toContain("[entrée publique");
  });

  test("les notes renvoient la documentation courante, jamais une version supprimée", async () => {
    const ctx = context({ "docs/r.md": "# Port\nLivraison offerte dès 50 euros\n" });
    expect(await use(ctx, "search_notes", { query: "livraison" })).toContain("docs/r.md:1");
    await use(ctx, "edit_file", {
      path: "docs/r.md",
      version: version(ctx, "docs/r.md"),
      oldText: "Livraison offerte dès 50 euros",
      newText: "Sans objet",
    });
    expect(await use(ctx, "search_notes", { query: "livraison" })).toBe("zéro résultat");
  });
});

describe("édition", () => {
  const edit = (ctx: ToolContext, oldText: string, newText: string, v = version(ctx, "a.js")) =>
    use(ctx, "edit_file", { path: "a.js", version: v, oldText, newText });

  test("remplace un fragment unique et rend le diff", async () => {
    const ctx = context({ "a.js": "a > 0; // note humaine\n" });
    expect(await edit(ctx, "a > 0", "a >= 0")).toContain("+a >= 0; // note humaine");
    expect(ctx.candidate.read("a.js").text).toBe("a >= 0; // note humaine\n");
    expect(ctx.store.tree(ctx.session.id, 0)["a.js"]!.hash).not.toBe(ctx.candidate.tree["a.js"]!.hash);
  });

  test("refuse version périmée, fragment absent, ambigu ou inchangé", async () => {
    const ctx = context({ "a.js": "x\nx\ny\n" });
    await expect(edit(ctx, "y", "z", "0".repeat(12))).rejects.toThrow(/relire/);
    await expect(edit(ctx, "w", "z")).rejects.toThrow(/absent/);
    await expect(edit(ctx, "3| y", "z")).rejects.toThrow(/numéros de ligne/);
    await expect(edit(ctx, "x", "z")).rejects.toThrow(/plusieurs fois/);
    await expect(edit(ctx, "y", "y")).rejects.toThrow(/identique/);
  });

  test("ne traite pas les motifs $ du remplacement et conserve CRLF", async () => {
    const ctx = context({ "a.js": "un\r\ndeux\r\n" });
    await edit(ctx, "un\ndeux", "$&\ntrois");
    expect(ctx.candidate.read("a.js").text).toBe("$&\r\ntrois\r\n");
  });

  test("crée un fichier sans jamais écraser", async () => {
    const ctx = context({ "a.js": "" });
    await use(ctx, "create_file", { path: "test/a.test.js", content: "x" });
    expect(ctx.candidate.paths).toEqual(["a.js", "test/a.test.js"]);
    expect(() => createFile.plan({ path: "a.js", content: "x" }, ctx)).toThrow(/existe déjà/);
    expect(() => createFile.plan({ path: "a.js/b", content: "x" }, ctx)).toThrow(/conflit/);
    expect(() => createFile.plan({ path: ".env", content: "x" }, ctx)).toThrow(/secrets/);
    expect(() => createFile.plan({ path: "../b", content: "x" }, ctx)).toThrow(/traversée/);
  });

  test("une question n'expose aucun outil d'écriture", () => {
    const { session } = context({}, { kind: "question" });
    expect([...toolsFor(session).keys()]).not.toContain("edit_file");
  });

  test("l'effet signale l'ajout d'un secret factice", () => {
    const ctx = context({ "a.js": "x\n" });
    const plan = editFile.plan(
      { path: "a.js", version: version(ctx, "a.js"), oldText: "x", newText: "ghp_" + "a".repeat(36) },
      ctx,
    );
    expect(plan.effect).toMatchObject({ addsSecret: true });
  });

  test("un secret déjà présent n'autorise ni un second secret ni une valeur expurgée réécrite", () => {
    const ctx = context({ "a.js": `const t = "ghp_${"a".repeat(36)}";\nx\n` });
    const replaceX = (newText: string) =>
      editFile.plan({ path: "a.js", version: version(ctx, "a.js"), oldText: "x", newText }, ctx).effect;
    expect(replaceX("y")).toMatchObject({ addsSecret: false });
    expect(replaceX(`ghp_${"b".repeat(36)}`)).toMatchObject({ addsSecret: true });
    expect(replaceX(REDACTED)).toMatchObject({ addsSecret: true });
  });
});
