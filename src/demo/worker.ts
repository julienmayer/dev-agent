import { BUILTIN_PROFILES } from "../checks.ts";
import { Engine } from "../engine/engine.ts";
import { DockerSandbox } from "../sandbox/docker.ts";
import { DEFAULT_LIMITS } from "../state.ts";
import { Store } from "../store.ts";
import { DEMO_CONTRACT, demoModel } from "./scenario.ts";

/** Processus de démonstration qui s'arrête brutalement une fois l'intention d'éditer enregistrée. */
const [database, repoPath] = process.argv.slice(2) as [string, string];
const store = new Store(database);
const signal = new AbortController().signal;
const engine = new Engine(
  {
    store,
    sandbox: new DockerSandbox(),
    profiles: BUILTIN_PROFILES,
    approver: async (approval) => {
      process.stdout.write(
        `\n— Accord demandé —\n${approval.description}\n→ oui, une seule fois (réponse de la démonstration)\n`,
      );
      return "granted";
    },
    onText: (text) => void process.stdout.write(`\n${text}\n`),
    onNotice: (notice) => void process.stdout.write(`  · ${notice}\n`),
    checkpoint: (point, tool) => {
      if (point === "after_intent" && tool === "edit_file") process.kill(process.pid, "SIGKILL");
    },
  },
  demoModel(store),
);
const session = await engine.create(
  { repoPath, contract: DEMO_CONTRACT, limits: DEFAULT_LIMITS, repoMap: true },
  signal,
);
await engine.drive(session.id, signal);
