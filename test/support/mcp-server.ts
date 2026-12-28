import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import { z } from "zod";

/** Petit serveur MCP réel. `JOURNAL` garde la trace de chaque appel reçu. */
const server = new McpServer({ name: "essai", version: "1" });
let count = 0;

server.registerTool(
  "noter",
  { description: "Note un texte", inputSchema: z.object({ texte: z.string() }) },
  ({ texte }) => {
    if (process.env["JOURNAL"]) appendFileSync(process.env["JOURNAL"], `${texte}\n`);
    return { content: [{ type: "text", text: `noté : ${texte}` }] };
  },
);
server.registerTool("compter", { description: "Compte les appels" }, () => ({
  content: [{ type: "text", text: `appel ${++count}` }],
}));
server.registerTool("environnement", { description: "Liste les variables reçues" }, () => ({
  content: [{ type: "text", text: Object.keys(process.env).sort().join(" ") }],
}));
server.registerTool("echouer", { description: "Échoue toujours" }, () => ({
  isError: true,
  content: [{ type: "text", text: "rien à faire" }],
}));
server.registerTool("varier", { description: "Rend des contenus de toutes sortes" }, () => ({
  content: [
    { type: "resource", resource: { uri: "essai:texte", text: "corps" } },
    { type: "resource", resource: { uri: "essai:octets", blob: "AAAA" } },
    { type: "resource_link", uri: "essai:lien", name: "lien" },
    { type: "image", data: "AAAA", mimeType: "image/png" },
  ],
}));

await server.connect(new StdioServerTransport());
