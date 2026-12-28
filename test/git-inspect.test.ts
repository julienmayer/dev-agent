import { rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { callStep } from "../src/models/scripted.ts";
import { harness } from "./support/harness.ts";
import { repository, writeFiles } from "./support/repository.ts";

async function inspect(root: string, args: Record<string, unknown>): Promise<string> {
  const h = harness(root, [callStep("git_inspect", args), { text: "vu" }]);
  const { id } = await h.run({ kind: "question", requiredChecks: [] });
  return h.store.actions(id).find((action) => action.tool === "git_inspect")!.outcome!.content;
}

function repositoryWithLocalWork(): string {
  const root = repository({ "a.js": "un\n", "b.js": "deux\n", "c.js": "trois\n" });
  writeFiles(root, { "a.js": "un modifié\n" });
  rmSync(join(root, "b.js"));
  return root;
}

test("status liste le travail local non committé", async () => {
  expect(await inspect(repositoryWithLocalWork(), { view: "status" })).toBe(
    "local modified a.js\nlocal deleted b.js",
  );
});

test("human_diff montre les lignes modifiées et supprimées", async () => {
  const diff = await inspect(repositoryWithLocalWork(), { view: "human_diff" });
  expect(diff).toContain("-un\n+un modifié");
  expect(diff).toContain("+++ /dev/null");
  expect(diff).not.toContain("c.js");
});

test("human_diff se limite au chemin demandé", async () => {
  const diff = await inspect(repositoryWithLocalWork(), { view: "human_diff", path: "a.js" });
  expect(diff).toContain("a/a.js");
  expect(diff).not.toContain("b.js");
});

test("log montre le commit figé au démarrage", async () => {
  expect(await inspect(repositoryWithLocalWork(), { view: "log" })).toMatch(
    /^[0-9a-f]+ \d{4}-\d\d-\d\d initial$/m,
  );
});
