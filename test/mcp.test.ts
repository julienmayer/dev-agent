import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { afterAll, beforeAll, describe, expect, onTestFinished, test } from "vitest";
import { connectMcp, mcpServerSchema, type McpConnection } from "../src/extensions/mcp.ts";
import { callStep } from "../src/models/scripted.ts";
import { answering, harness } from "./support/harness.ts";
import { repository } from "./support/repository.ts";
import { serve } from "./support/wire.ts";

const signal = new AbortController().signal;
const journal = join(mkdtempSync(join(tmpdir(), "devagent-mcp-")), "journal");
const server = mcpServerSchema.parse({
  command: process.execPath,
  args: [join(import.meta.dirname, "support/mcp-server.ts")],
  env: { JOURNAL: journal },
});

let connection: McpConnection;
beforeAll(async () => void (connection = await connectMcp("essai", server, signal)));
afterAll(async () => {
  await connection.close();
  rmSync(dirname(journal), { recursive: true, force: true });
});

const chat = { kind: "chat", requiredChecks: [] } as { kind: "chat"; requiredChecks: string[] };
const start = (steps: Parameters<typeof harness>[1], answer: "granted" | "denied" = "granted") => {
  const { approver, requests } = answering(answer);
  const h = harness(repository({ "a.txt": "un\n" }), steps, { approver, extensions: connection.tools });
  return { ...h, requests };
};
const lastResult = (h: ReturnType<typeof start>, id: string) =>
  h.store.messages(id).findLast((message) => message.role === "tool")!.content;

describe("outils MCP", () => {
  test("présente chaque outil avec son schéma, sous un nom qui dit d'où il vient", () => {
    const noter = connection.tools.find((tool) => tool.definition.name === "mcp__essai__noter")!;
    expect(noter.definition).toMatchObject({
      description: "Note un texte",
      parameters: { type: "object", required: ["texte"] },
    });
  });

  test("montre l'appel exact, puis l'exécute après accord", async () => {
    const h = start([callStep("mcp__essai__noter", { texte: "bonjour" }), { text: "Fait." }]);
    const { id } = await h.run(chat);
    expect(h.requests[0]).toContain('noter du serveur MCP essai\n  arguments : {"texte":"bonjour"}');
    expect(lastResult(h, id)).toBe("noté : bonjour");
    expect(readFileSync(journal, "utf8")).toBe("bonjour\n");
  });

  test("un refus n'atteint jamais le serveur", async () => {
    const before = readFileSync(journal, "utf8");
    const h = start([callStep("mcp__essai__noter", { texte: "interdit" }), { text: "Refusé." }], "denied");
    await h.run(chat);
    expect(readFileSync(journal, "utf8")).toBe(before);
  });

  test("hors d'une conversation, exige que le mandat le prévoie", async () => {
    const names = async (granted: "mcp"[]) => {
      const h = start([{ text: "Réponse." }]);
      await h.run({ kind: "question", granted });
      return h.model.requests[0]!.tools.map((tool) => tool.name);
    };
    expect(await names([])).not.toContain("mcp__essai__noter");
    expect(await names(["mcp"])).toContain("mcp__essai__noter");
  });

  test("transmet une erreur de l'outil comme une observation", async () => {
    const h = start([callStep("mcp__essai__echouer", {}), { text: "Tant pis." }]);
    const { id } = await h.run(chat);
    expect(h.store.actions(id)[0]!.outcome).toMatchObject({
      code: "mcp_tool_error",
      content: "rien à faire",
    });
  });

  test("rend les textes et nomme les contenus qu'il ne sait pas montrer", async () => {
    const h = start([callStep("mcp__essai__varier", {}), { text: "Vu." }]);
    const { id } = await h.run(chat);
    expect(lastResult(h, id)).toBe(
      "corps\n[ressource binaire : essai:octets]\n[ressource : essai:lien]\n[contenu image non pris en charge]",
    );
  });

  test("ne transmet au serveur ni clé ni proxy", async () => {
    process.env["OPENAI_API_KEY"] = "cle-factice";
    try {
      const other = await connectMcp("essai", server, signal);
      const h = harness(
        repository({ "a.txt": "un\n" }),
        [callStep("mcp__essai__environnement", {}), { text: "Vu." }],
        { approver: answering("granted").approver, extensions: other.tools },
      );
      const { id } = await h.run(chat);
      await other.close();
      expect(h.store.actions(id)[0]!.outcome!.content.split(" ")).toContain("JOURNAL");
      expect(h.store.actions(id)[0]!.outcome!.content).not.toMatch(/OPENAI|PROXY/i);
    } finally {
      delete process.env["OPENAI_API_KEY"];
    }
  });

  test("une même demande dont la réponse change n'est pas une impasse", async () => {
    const again = callStep("mcp__essai__compter", {});
    const h = start([again, again, again, again, { text: "Compté." }]);
    expect(await h.run(chat)).toMatchObject({ reason: "réponse fournie" });
  });

  test("après une coupure, un appel déjà parti n'est pas relancé", async () => {
    const h = start([callStep("mcp__essai__noter", { texte: "une fois" }), { text: "Vérifions." }]);
    h.deps.checkpoint = (point, tool) => {
      if (point === "after_effect" && tool === "mcp__essai__noter") throw new Error("coupure");
    };
    await expect(h.run(chat)).rejects.toThrow("coupure");
    delete h.deps.checkpoint;
    const [session] = h.store.sessions();
    await h.engine.drive(session!.id, signal);
    expect(lastResult(h, session!.id)).toContain("vérifier avant de recommencer");
    expect(readFileSync(journal, "utf8").match(/une fois/g)).toHaveLength(1);
  });
});

test("un serveur introuvable ou mal configuré se signale clairement", async () => {
  const absent = mcpServerSchema.parse({ command: "/absent/serveur" });
  await expect(connectMcp("x", absent, signal)).rejects.toThrow("serveur MCP x");
  const incomplete = mcpServerSchema.parse({ command: "node", env: { JETON: "${VARIABLE_ABSENTE}" } });
  await expect(connectMcp("x", incomplete, signal)).rejects.toThrow("VARIABLE_ABSENTE");
});

test("joint aussi un serveur HTTP, avec un jeton lu dans l'environnement", async () => {
  const seen = new Set<string | undefined>();
  const handler = createMcpHandler(() => {
    const remote = new McpServer({ name: "distant", version: "1" });
    remote.registerTool("saluer", { description: "Salue" }, () => ({
      content: [{ type: "text", text: "bonjour" }],
    }));
    return remote;
  });
  const { url } = await serve(async ({ body, headers }, response) => {
    seen.add(headers.authorization);
    const answer = await handler.fetch(
      new Request(url, {
        method: "POST",
        headers: headers as Record<string, string>,
        body: JSON.stringify(body),
      }),
    );
    response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(await answer.text());
  });
  process.env["JETON_ESSAI"] = "abc";
  onTestFinished(() => void delete process.env["JETON_ESSAI"]);
  const remote = mcpServerSchema.parse({ url, headers: { Authorization: "Bearer ${JETON_ESSAI}" } });
  const { tools, close } = await connectMcp("distant", remote, signal);
  const h = harness(
    repository({ "a.txt": "un\n" }),
    [callStep("mcp__distant__saluer", {}), { text: "Fait." }],
    { approver: answering("granted").approver, extensions: tools },
  );
  const { id } = await h.run(chat);
  await close();
  expect(h.store.actions(id)[0]!.outcome).toMatchObject({ status: "ok", content: "bonjour" });
  expect(seen).toEqual(new Set(["Bearer abc"]));
});
