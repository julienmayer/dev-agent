import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { sha256 } from "../../src/util.ts";
import { repository } from "../support/repository.ts";
import { cli } from "../support/cli.ts";
import { ollamaChunks, sendLines, serve, type WireReply } from "../support/wire.ts";

const SOURCE = "export const positive = (v) => v > 0;\n";
const TEST = `import { test } from "node:test"; import assert from "node:assert"; import { positive } from "./a.js"; test("zéro", () => assert(positive(0)));\n`;

test("parcours complet : attente d'accord, décision, reprise, puis application", async () => {
  const root = repository({ "package.json": '{"type":"module"}', "a.js": SOURCE, "a.test.js": TEST });
  const script: WireReply[] = [
    { calls: [{ name: "read_file", arguments: { path: "a.js" } }] },
    {
      calls: [
        {
          name: "edit_file",
          arguments: {
            path: "a.js",
            version: sha256(SOURCE).slice(0, 12),
            oldText: "v > 0",
            newText: "v >= 0",
          },
        },
      ],
    },
    { text: "Corrigé." },
  ];
  let turn = 0;
  const { url } = await serve((_, response) => sendLines(response, ollamaChunks(script[turn++]!)));
  const run = cli({ DEVAGENT_OLLAMA_URL: url, DEVAGENT_MODEL: "ollama:essai" });

  const first = await run("run", "Corriger zéro", "--repo", root, "--allow", "check", "--json");
  expect(first.code).toBe(3);
  const { session, pendingApprovals } = JSON.parse(first.stdout) as {
    session: string;
    pendingApprovals: { description: string }[];
  };
  expect(pendingApprovals[0]!.description).toContain("+export const positive = (v) => v >= 0;");

  expect((await run("approve", session)).stdout).toContain(`devagent resume ${session}`);
  const resumed = await run("resume", session, "--json");
  expect(resumed.code).toBe(0);
  expect(JSON.parse(resumed.stdout)).toMatchObject({
    status: "succeeded",
    applied: false,
    checks: [{ verdict: "failed" }, { verdict: "passed", tests: { total: 1 } }],
  });
  expect(readFileSync(join(root, "a.js"), "utf8")).toBe(SOURCE);

  expect((await run("apply", session)).code).toBe(3);
  expect(readFileSync(join(root, "a.js"), "utf8")).toBe(SOURCE);
  expect((await run("approve", session)).stdout).toContain(`devagent apply ${session}`);
  expect((await run("apply", session)).code).toBe(0);
  expect(readFileSync(join(root, "a.js"), "utf8")).toContain("v >= 0");
}, 60_000);

test("la démonstration est rejouable", async () => {
  const result = await cli()("demo");
  expect(result.code).toBe(0);
  expect(result.stdout).toContain(
    "Éditions enregistrées malgré la panne : 1. Commentaire local conservé : oui.",
  );
}, 60_000);
