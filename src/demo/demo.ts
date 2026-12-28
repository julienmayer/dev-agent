import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, join } from "node:path";
import { BUILTIN_PROFILES } from "../checks.ts";
import { buildReport, EXIT_CODES, renderReport } from "../cli/report.ts";
import { applyToOriginal } from "../engine/apply.ts";
import { Engine } from "../engine/engine.ts";
import type { EngineDependencies } from "../engine/runtime.ts";
import { DockerSandbox } from "../sandbox/docker.ts";
import { Store } from "../store.ts";
import { demoModel, HUMAN_COMMENT, prepareRepository } from "./scenario.ts";

const say = (text: string): void => void process.stdout.write(`${text}\n`);
const title = (text: string): void => say(`\n=== ${text} ===`);

/** Correction, décision de permission puis reprise après panne, avec un modèle scripté. */
export async function runDemo(signal: AbortSignal): Promise<number> {
  const workspace = mkdtempSync(join(tmpdir(), "devagent-demo-"));
  const repo = join(workspace, "boutique");
  const database = join(workspace, "etat", "devagent.db");
  try {
    mkdirSync(repo);
    prepareRepository(repo);
    title("1. Correction dans un premier processus");
    if (!runUntilKilled(database, repo)) return 1;
    title("2. Processus tué par SIGKILL avant l'écriture : reprise dans un second processus");
    return await resumeAndApply(database, repo, signal);
  } finally {
    rmSync(workspace, { recursive: true, force: true });
  }
}

function runUntilKilled(database: string, repo: string): boolean {
  const worker = join(import.meta.dirname, `worker${extname(import.meta.filename)}`);
  const { signal, status } = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", worker, database, repo],
    {
      stdio: ["ignore", "inherit", "inherit"],
    },
  );
  if (signal === "SIGKILL") return true;
  say(`Le premier processus devait être interrompu, il s'est terminé avec ${status}.`);
  return false;
}

async function resumeAndApply(database: string, repo: string, signal: AbortSignal): Promise<number> {
  const store = new Store(database);
  const sandbox = new DockerSandbox();
  try {
    const deps = demoDependencies(store, sandbox);
    const { id } = store.sessions()[0]!;
    const session = await new Engine(deps, demoModel(store, id)).drive(id, signal);
    title("3. Résumé établi depuis le journal");
    say(renderReport(buildReport(store, id)));
    if (session.status !== "succeeded") return EXIT_CODES[session.status];

    title("4. Application au dépôt original, sous accord distinct");
    const { status, content } = await applyToOriginal(deps, id, signal);
    say(content);
    return checkPromises(store, id, repo) && status === "ok" ? 0 : 1;
  } finally {
    sandbox.close();
    store.close();
  }
}

function demoDependencies(store: Store, sandbox: DockerSandbox): EngineDependencies {
  return {
    store,
    sandbox,
    profiles: BUILTIN_PROFILES,
    // L'accord du premier processus a été consommé : la reprise en demande un nouveau.
    approver: async ({ description }) => {
      say(`\n— Accord demandé —\n${description}\n→ oui, une seule fois (réponse de la démonstration)`);
      return "granted";
    },
    onText: (text) => say(`\n${text}`),
    onNotice: (notice) => say(`  · ${notice}`),
  };
}

/** Une seule édition malgré la panne, et le commentaire local toujours là. */
function checkPromises(store: Store, sessionId: string, repo: string): boolean {
  const edits = store.events(sessionId).filter((event) => event.type === "revision.created").length;
  const commentKept = readFileSync(join(repo, "src/validation/percent.js"), "utf8").includes(HUMAN_COMMENT);
  say(
    `\nÉditions enregistrées malgré la panne : ${edits}. Commentaire local conservé : ${commentKept ? "oui" : "non"}.`,
  );
  return edits === 1 && commentKept;
}
