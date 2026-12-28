import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { Store } from "../../src/store.ts";
import { containerName } from "../../src/tools/tool.ts";
import { repository, temporaryDirectory } from "../support/repository.ts";
import { ollamaChunks, sendLines, serve } from "../support/wire.ts";

/** Suite volontairement lente : le conteneur est en cours d'exécution quand le signal arrive. */
const SLOW = `import { test } from "node:test"; test("lent", () => new Promise((r) => setTimeout(r, 4000)));\n`;

const isPresent = (container: string): boolean =>
  execFileSync("docker", ["ps", "--all", "--quiet", "--filter", `name=^/${container}$`], {
    encoding: "utf8",
  }).trim() !== "";

/** Nom du conteneur lancé par cette session, lu dans son journal : d'autres tests lancent les leurs. */
function launchedContainer(home: string): string | undefined {
  const path = join(home, "devagent.db");
  if (!existsSync(path)) return undefined;
  const store = new Store(path);
  try {
    const actions = store.sessions().flatMap(({ id }) => store.actions(id));
    const check = actions.find(({ tool, status }) => tool === "run_check" && status === "intent");
    return check && containerName(check.id);
  } finally {
    store.close();
  }
}

async function waitForContainer(home: string): Promise<string> {
  for (const limit = Date.now() + 10_000; Date.now() < limit;) {
    const container = launchedContainer(home);
    if (container && isPresent(container)) return container;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("le contrôle n'a pas démarré");
}

async function start() {
  const root = repository({ "a.test.mjs": SLOW });
  const { url } = await serve((_, response) =>
    sendLines(response, ollamaChunks({ text: "Rien à changer." })),
  );
  const home = temporaryDirectory();
  const launch = (...args: string[]) =>
    spawn(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../../src/cli.ts"), ...args],
      {
        env: {
          PATH: process.env["PATH"] ?? "",
          HOME: home,
          DEVAGENT_HOME: home,
          DEVAGENT_OLLAMA_URL: url,
          DEVAGENT_MODEL: "ollama:essai",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  const child = launch("run", "Essai", "--repo", root, "--allow", "edit,check", "--json");
  const container = await waitForContainer(home);
  await new Promise((resolve) => setTimeout(resolve, 500));
  return { child, launch, exists: () => isPresent(container) };
}

function finished(child: ReturnType<typeof spawn>): Promise<{ code: number | null; stdout: string }> {
  let stdout = "";
  child.stdout!.on("data", (chunk) => (stdout += String(chunk)));
  return new Promise((resolve) => child.on("close", (code) => resolve({ code, stdout })));
}

test("Ctrl+C arrête le conteneur et termine la session", async () => {
  const { child, exists } = await start();
  const end = finished(child);
  child.kill("SIGINT");
  const { code, stdout } = await end;
  expect(code).toBe(130);
  expect(JSON.parse(stdout)).toMatchObject({ status: "cancelled" });
  expect(exists()).toBe(false);
}, 30_000);

test("après un SIGKILL, la reprise supprime le conteneur orphelin avant de relancer", async () => {
  const { child, launch, exists } = await start();
  const end = finished(child);
  child.kill("SIGKILL");
  await end;
  expect(exists()).toBe(true);
  const listed = await finished(launch("sessions", "--json"));
  const [{ id, status }] = JSON.parse(listed.stdout) as [{ id: string; status: string }];
  expect(status).toBe("running");
  const resumed = await finished(launch("resume", id, "--json"));
  expect(exists()).toBe(false);
  // Aucune modification n'a été proposée : la reprise aboutit, mais la tâche reste un échec honnête.
  expect(resumed.code).toBe(1);
  expect(JSON.parse(resumed.stdout)).toMatchObject({ status: "failed", checks: [{ verdict: "passed" }] });
}, 40_000);
