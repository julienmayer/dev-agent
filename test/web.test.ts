import type { ServerResponse } from "node:http";
import { describe, expect, test } from "vitest";
import { callStep } from "../src/models/scripted.ts";
import type { Tool } from "../src/tools/tool.ts";
import { webFetch, webSearch } from "../src/tools/web.ts";
import { isPublicAddress } from "../src/web/address.ts";
import { htmlToText } from "../src/web/page.ts";
import { answering, harness } from "./support/harness.ts";
import { repository } from "./support/repository.ts";
import { serve } from "./support/wire.ts";

const everywhere = webFetch(() => true); // les serveurs d'essai sont locaux

async function use(tool: Tool, args: unknown) {
  const h = harness(
    repository({ "a.txt": "un\n" }),
    [callStep(tool.definition.name, args), { text: "Lu." }],
    { extensions: [tool] },
  );
  const { id } = await h.run({ kind: "question", granted: ["web"] });
  return h.store.actions(id)[0]!.outcome!;
}

const html = (response: ServerResponse, body: string) =>
  void response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);

describe("adresses", () => {
  test.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.20.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "fe80::1",
    "fd00::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "64:ff9b::7f00:1",
    "2002:7f00:1::",
    "localhost",
  ])("refuse %s", (address) => expect(isPublicAddress(address)).toBe(false));

  test.each(["1.1.1.1", "172.32.0.1", "2606:4700:4700::1111"])("admet %s", (address) =>
    expect(isPublicAddress(address)).toBe(true),
  );
});

describe("lecture d'une page", () => {
  test("rend le texte, sans script ni style", async () => {
    const { url } = await serve((_, response) =>
      html(response, "<head><title>T</title></head><h1>Titre</h1><script>mal()</script><p>a &amp; b</p>"),
    );
    expect((await use(everywhere, { url })).content).toBe(`${url}/ · partie 1 sur 1\nT\nTitre\na & b`);
  });

  test("lit une page longue par parties", async () => {
    const { url } = await serve((_, response) => html(response, `${"a".repeat(16_000)}fin`));
    expect((await use(everywhere, { url, part: 2 })).content).toContain("partie 2 sur 2\nfin");
    expect((await use(everywhere, { url, part: 3 })).code).toBe("no_such_part");
  });

  test("n'atteint ni une adresse locale, ni un nom qui y mène", async () => {
    let reached = false;
    const { url } = await serve((_, response) => ((reached = true), html(response, "secret")));
    const { port } = new URL(url);
    for (const host of ["127.0.0.1", "localhost", "[::1]", "2130706433"]) {
      expect((await use(webFetch(), { url: `http://${host}:${port}/` })).code).toBe("private_address");
    }
    expect(reached).toBe(false);
  });

  test("suit une redirection du même site, signale celle qui en sort", async () => {
    const { url } = await serve((request, response) => {
      if (request.path === "/fin") return html(response, "arrivé");
      const location = request.path === "/ailleurs" ? "https://exemple.invalid/" : "/fin";
      response.writeHead(302, { location }).end();
    });
    expect((await use(everywhere, { url })).content).toContain("arrivé");
    expect(await use(everywhere, { url: `${url}/ailleurs` })).toMatchObject({
      code: "redirected",
      content: expect.stringContaining("https://exemple.invalid/"),
    });
  });

  test.each([
    ["une erreur du site", 404, "text/html", "unreadable_page"],
    ["un contenu binaire", 200, "image/png", "unreadable_page"],
  ])("signale %s", async (_name, status, type, code) => {
    const { url } = await serve(
      (_, response) => void response.writeHead(status, { "content-type": type }).end("x"),
    );
    expect((await use(everywhere, { url })).code).toBe(code);
  });

  test.each(["file:///etc/passwd", "http://nom:passe@exemple.fr", "exemple"])(
    "refuse l'adresse %s",
    async (url) => expect((await use(everywhere, { url })).code).toBe("invalid_url"),
  );

  test("dans une conversation, demande un accord pour l'adresse exacte", async () => {
    const { approver, requests } = answering("denied");
    const h = harness(
      repository({ "a.txt": "un\n" }),
      [callStep("web_fetch", { url: "https://exemple.invalid/?q=code" }), { text: "Refusé." }],
      { approver, extensions: [everywhere] },
    );
    await h.run({ kind: "chat", requiredChecks: [], granted: [] });
    expect(requests[0]).toContain("Consulter sur le web https://exemple.invalid/?q=code");
  });
});

test("décode les entités et garde ce qui n'en est pas", () => {
  expect(htmlToText("&eacute;&#233;&#xE9; &lt;a&gt; &#9999999; 1 < 2<!-- caché --> fin")).toBe(
    "&eacute;éé <a> &#9999999; 1 < 2 fin",
  );
});

test("une page hostile ne bloque pas la conversion", () => {
  const started = performance.now();
  htmlToText("<script".repeat(200_000));
  htmlToText("<!--".repeat(200_000));
  htmlToText("<".repeat(500_000));
  expect(performance.now() - started).toBeLessThan(2_000);
});

describe("recherche", () => {
  test("interroge l'instance choisie et rend titres, adresses et extraits", async () => {
    let asked = "";
    const { url } = await serve((request, response) => {
      asked = request.path;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          results: [
            { title: "Node", url: "https://nodejs.org", content: "Doc" },
            { title: "B", url: "https://b" },
          ],
        }),
      );
    });
    const { content } = await use(webSearch(`${url}/search`), { query: "node & sqlite", limit: 1 });
    expect(content).toBe("Node\nhttps://nodejs.org\nDoc");
    expect(asked).toBe("/search?q=node+%26+sqlite&format=json");
  });

  test("explique un refus du moteur de recherche", async () => {
    const { url } = await serve((_, response) => void response.writeHead(403).end());
    expect((await use(webSearch(url), { query: "x" })).content).toContain("format JSON");
  });
});
