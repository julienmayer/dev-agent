import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { repository, temporaryDirectory, writeFiles } from "./support/repository.ts";
import { cli } from "./support/cli.ts";
import { ollamaChunks, sendLines, serve, type WireReply } from "./support/wire.ts";

async function ollamaServer(replies: WireReply[]): Promise<Record<string, string>> {
  let turn = 0;
  const { url } = await serve((_, response) =>
    sendLines(response, ollamaChunks(replies[turn++] ?? { text: "Fin." })),
  );
  return { DEVAGENT_OLLAMA_URL: url, DEVAGENT_MODEL: "ollama:essai" };
}

describe("usage", () => {
  test.each([
    [["--help"], 0, "Codes de sortie"],
    [[], 2, ""],
    [["inconnue"], 2, ""],
    [["toString"], 2, ""],
    [["ask", "x"], 2, ""],
    [["ask", "x", "--model", "openai:m"], 2, ""],
    [["ask", "x", "--model", "autre:m"], 2, ""],
    [["ask", "x", "--allow", "tout", "--model", "ollama:m"], 2, ""],
    [["ask", "x", "--max-turns", "abc"], 2, ""],
    [["show", "s_absente"], 1, ""],
  ])("%j rend le code %i", async (args, code, expected) => {
    const result = await cli()(...args);
    expect(result).toMatchObject({ code, stdout: expect.stringContaining(expected) });
    if (code !== 0) expect(result.stderr).toMatch(/^erreur : /);
  });

  test("n'accepte pas un modèle distant sans prix déclaré", async () => {
    const result = await cli({ OPENAI_API_KEY: "cle-factice" })("ask", "x", "--model", "openai:m");
    expect(result).toMatchObject({ code: 2, stderr: expect.stringContaining("prix inconnu") });
  });

  test("signale une configuration invalide", async () => {
    const path = join(temporaryDirectory(), "c.json");
    writeFileSync(
      path,
      JSON.stringify({
        profiles: { test: { kind: "test", image: "node:latest", argv: ["x"], parser: "exit-code" } },
      }),
    );
    expect(await cli()("ask", "x", "--model", "ollama:m", "--config", path)).toMatchObject({
      code: 2,
      stderr: expect.stringContaining("épinglée"),
    });
  });
});

describe("question, suivi et effacement", () => {
  test("répond, liste, exporte sans contenu puis efface", async () => {
    const root = repository({ "a.js": "export const CONTENU_PRIVE = 1;\n" });
    const run = cli(
      await ollamaServer([
        { calls: [{ name: "read_file", arguments: { path: "a.js" } }] },
        { text: "Une constante.\u001b[31m" },
      ]),
    );
    const asked = await run("ask", "Que contient a.js ?", "--repo", root, "--json");
    expect(asked.code).toBe(0);
    const report = JSON.parse(asked.stdout) as { session: string };
    expect(report).toMatchObject({ status: "succeeded", diff: "", usage: { turns: 2, toolCalls: 1 } });

    const shown = await run("show", report.session);
    expect(shown.stdout).toContain("Une constante.");
    expect(shown.stdout).not.toContain("\u001b");
    expect((await run("sessions")).stdout).toContain(report.session);
    const trace = (await run("export", report.session)).stdout;
    expect(JSON.parse(trace)).toMatchObject({ session: { id: report.session } });
    expect(trace).not.toContain("CONTENU_PRIVE");
    expect((await run("resume", report.session)).code).toBe(2);
    expect((await run("purge", report.session)).code).toBe(0);
    expect((await run("show", report.session)).code).toBe(1);
  });

  test("un budget épuisé se reprend avec une limite relevée", async () => {
    const root = repository({ "a.js": "x\n" });
    const run = cli(
      await ollamaServer([{ calls: [{ name: "search", arguments: { query: "x" } }] }, { text: "Trouvé." }]),
    );
    const first = await run("ask", "Où est x ?", "--repo", root, "--max-turns", "1", "--json");
    expect(first.code).toBe(4);
    const { session } = JSON.parse(first.stdout) as { session: string };
    expect(await run("resume", session, "--max-turns", "3", "--json")).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("Trouvé."),
    });
  });
});

describe("chat", () => {
  test("enchaîne les demandes, montre le diff puis reprend plus tard", async () => {
    const env = await ollamaServer([
      { calls: [{ name: "create_file", arguments: { path: "b.txt", content: "bonjour\n" } }] },
      { text: "Fichier créé." },
      { text: "Il contient bonjour." },
      { text: "Toujours là." },
    ]);
    const home = { ...env, DEVAGENT_HOME: temporaryDirectory() };
    const repo = repository({ "a.txt": "x\n" });
    const lines = [
      "Crée b.txt",
      "/diff",
      "/appliquer",
      "/aide",
      "/inconnue",
      "Que contient-il ?",
      "/quitter",
    ];
    const first = await cli(home, lines)("chat", "--repo", repo, "--allow", "edit");
    expect(first).toMatchObject({ code: 0, stderr: expect.stringContaining("inconnue : /inconnue") });
    expect(first.stdout).toMatch(/Fichier créé\.[^]*\+bonjour[^]*Il contient bonjour\./);
    const id = /devagent chat (s_\w+)/.exec(first.stderr)![1]!;
    expect(existsSync(join(repo, "b.txt"))).toBe(false);
    expect((await cli(home)("approve", id)).stdout).toContain(`devagent apply ${id}`);
    expect(await cli(home)("apply", id)).toMatchObject({ code: 0 });
    expect(readFileSync(join(repo, "b.txt"), "utf8")).toBe("bonjour\n");
    const resumed = await cli(home, ["/diff", "Tu es là ?"])("chat", id);
    expect(resumed.stdout).toMatch(/aucune modification en attente[^]*Toujours là\./);
  });

  test("charge serveurs MCP et compétences de la personne, et signale ce qui manque", async () => {
    const received: string[] = [];
    let turn = 0;
    const replies: WireReply[] = [
      { calls: [{ name: "mcp__essai__noter", arguments: { texte: "bonjour" } }] },
      { text: "Noté." },
    ];
    const { url } = await serve(({ body }, response) => {
      received.push(JSON.stringify(body));
      sendLines(response, ollamaChunks(replies[turn++] ?? { text: "Fin." }));
    });
    const home = temporaryDirectory();
    writeFiles(home, {
      "skills/revue/SKILL.md": "---\nname: revue\ndescription: Relire\n---\nCommence par les tests.",
      "config.json": JSON.stringify({
        model: "ollama:essai",
        mcpServers: {
          essai: { command: process.execPath, args: [join(import.meta.dirname, "support/mcp-server.ts")] },
          absent: { command: "/absent/serveur" },
        },
      }),
    });
    const env = { DEVAGENT_OLLAMA_URL: url, DEVAGENT_HOME: home };
    const repo = repository({ "a.txt": "x\n" });
    const result = await cli(env, ["/aide", "/revue le module a"])("chat", "--repo", repo, "--allow", "mcp");
    expect(result).toMatchObject({ code: 0, stdout: expect.stringMatching(/\/revue +Relire[^]*Noté\./) });
    expect(result.stderr).toContain("serveur MCP absent");
    expect(received.at(-1)).toContain("Commence par les tests.");
    expect(received.at(-1)).toContain("noté : bonjour");
    const { stdout } = await cli(env)("doctor");
    expect(stdout).toMatch(/ok +serveur MCP essai : 5 outil\(s\)[^]*ok +compétences : revue/);
  });

  test("sans terminal, une demande d'accord suspend la conversation", async () => {
    const env = await ollamaServer([
      { calls: [{ name: "run_command", arguments: { command: "make" } }] },
      { text: "Refusé." },
    ]);
    const home = { ...env, DEVAGENT_HOME: temporaryDirectory() };
    const waiting = await cli(home, ["Compile"])("chat", "--repo", repository({ "a.txt": "x\n" }));
    expect(waiting).toMatchObject({ code: 3, stdout: expect.stringContaining("devagent approve") });
    const id = /devagent chat (s_\w+)/.exec(waiting.stderr)![1]!;
    expect((await cli(home)("deny", id)).stdout).toContain(`devagent chat ${id}`);
    expect(await cli(home)("chat", id)).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("Refusé."),
    });
  });
});

test("les notes se créent, se corrigent et s'effacent", async () => {
  const root = repository({ "a.js": "x\n" });
  const run = cli();
  expect(
    (await run("memory", "add", "les montants sont en euros", "--repo", root, "--source-file", "a.js"))
      .stdout,
  ).toContain("source a.js");
  expect(
    (await run("memory", "edit", "1", "les montants sont en centimes", "--repo", root)).stdout,
  ).toContain("révision 2");
  expect((await run("memory", "search", "euros", "--repo", root)).stdout).toContain("zéro résultat");
  expect((await run("memory", "search", "centimes", "--repo", root)).stdout).toContain("1. les montants");
  expect((await run("memory", "remove", "1")).code).toBe(0);
  expect((await run("memory", "list")).stdout).toContain("aucune note");
});

test("une note globale vaut pour tous les dépôts", async () => {
  const run = cli();
  await run("memory", "add", "toujours en français", "--global", "--repo", repository({ "a.js": "x\n" }));
  const found = await run("memory", "search", "français", "--repo", repository({ "b.js": "y\n" }));
  expect(found.stdout).toContain("portée * · source utilisateur");
});

test("doctor signale ce qui manque et échoue si c'est indispensable", async () => {
  const result = await cli({ DOCKER_HOST: "unix:///absent.sock", DEVAGENT_OLLAMA_URL: "http://127.0.0.1:1" })(
    "doctor",
  );
  expect(result.code).toBe(1);
  expect(result.stdout).toMatch(/^ok +Node\.js/m);
  expect(result.stdout).toMatch(/^MANQUE +isolation du profil test/m);
  expect(result.stdout).toMatch(/^absent +Ollama : injoignable/m);
});
