import { appendFileSync } from "node:fs";
import { BUILTIN_PROFILES } from "../../src/checks.ts";
import { applyToOriginal } from "../../src/engine/apply.ts";
import { Engine } from "../../src/engine/engine.ts";
import type { EngineDependencies } from "../../src/engine/runtime.ts";
import { callStep, observedVersion, ScriptedModel } from "../../src/models/scripted.ts";
import type { GenerateRequest } from "../../src/models/adapter.ts";
import { DEFAULT_LIMITS } from "../../src/state.ts";
import { Store } from "../../src/store.ts";
import { FakeSandbox } from "./sandbox.ts";
import { contract } from "./session.ts";

/**
 * Processus réellement tué (SIGKILL) à un point donné.
 * Arguments : base, dépôt, journal des effets, outil visé, point de coupure, phase.
 */
const [database, repo, effects, tool, point, phase] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
  string,
  string,
];
const signal = new AbortController().signal;
const sandbox = new FakeSandbox();
const verdict = sandbox.verdict;
sandbox.verdict = (files, request) => {
  appendFileSync(effects, `${request.name}\n`);
  return verdict(files, request);
};
const deps: EngineDependencies = {
  store: new Store(database),
  sandbox,
  profiles: BUILTIN_PROFILES,
  approver: async () => "granted",
  checkpoint: (at, name) => {
    if (name === tool && at === point) process.kill(process.pid, "SIGKILL");
  },
};

const steps = [
  callStep("read_file", { path: "a.js" }),
  callStep("edit_file", (r: GenerateRequest) => ({
    path: "a.js",
    version: observedVersion(r, "a.js"),
    oldText: "un",
    newText: "deux",
  })),
  callStep("run_check", { profile: "test", targets: ["a.test.js"] }),
  { text: "terminé" },
];

if (phase === "apply") {
  const [session] = deps.store.sessions();
  const outcome = await applyToOriginal(deps, session!.id, signal);
  console.log(JSON.stringify(outcome));
} else {
  const known = deps.store.sessions()[0];
  // À la reprise, le script repart de l'étape qui suit les messages assistant déjà enregistrés.
  const done = known ? deps.store.messages(known.id).filter((m) => m.role === "assistant").length : 0;
  const engine = new Engine(deps, new ScriptedModel(steps.slice(done)));
  const session =
    known ??
    (await engine.create(
      { repoPath: repo, contract: contract(), limits: DEFAULT_LIMITS, repoMap: false },
      signal,
    ));
  console.log(JSON.stringify(await engine.drive(session.id, signal)));
}
