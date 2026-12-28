import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { cpus, tmpdir, totalmem } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { candidateDiff, revisionFiles } from "../src/candidate.ts";
import { BUILTIN_PROFILES, DEFAULT_IMAGE } from "../src/checks.ts";
import { createModel, loadConfig } from "../src/cli/config.ts";
import { exportTrace } from "../src/cli/report.ts";
import { Engine } from "../src/engine/engine.ts";
import type { ModelAdapter } from "../src/models/adapter.ts";
import { OllamaModel } from "../src/models/ollama.ts";
import { DockerSandbox } from "../src/sandbox/docker.ts";
import { DEFAULT_LIMITS, type Limits } from "../src/state.ts";
import { Store } from "../src/store.ts";
import { sha256 } from "../src/util.ts";
import { captureSnapshot } from "../src/workspace/snapshot.ts";
import { renderBenchReport, type Manifest, type RunRecord } from "./bench-report.ts";
import { createTaskRepository, TASKS, type EvalTask } from "./tasks.ts";
import { verifyCandidate } from "./verifier.ts";

/**
 * Compare « recherche et lecture seules » à la même configuration enrichie d'une carte.
 * Reprenable : les essais déjà enregistrés pour un même manifeste ne sont pas relancés.
 */
const { values } = parseArgs({
  options: {
    model: { type: "string", default: "ollama:qwen3:4b" },
    repetitions: { type: "string", default: "3" },
    tasks: { type: "string", default: TASKS.map((t) => t.id).join(",") },
    seed: { type: "string", default: "20261228" },
    out: { type: "string", default: join(import.meta.dirname, "results/bench") },
    "allow-paid": { type: "boolean", default: false },
  },
});

const LIMITS: Limits = {
  ...DEFAULT_LIMITS,
  maxTurns: 14,
  maxToolCalls: 20,
  reservedToolCalls: 3,
  maxDurationMs: 300_000,
  contextTokens: 8_192,
  outputTokens: 1_200,
};
const TEMPERATURE = 0.6;
const VARIANTS = ["base", "map"] as const;

interface Trial {
  id: string;
  task: EvalTask;
  variant: (typeof VARIANTS)[number];
  repetition: number;
}

const isLocal = values.model.startsWith("ollama:");
if (!isLocal && !values["allow-paid"]) {
  throw new Error("un modèle distant est payant : ajouter --allow-paid pour l'autoriser");
}

function modelFor({ repetition }: Trial): ModelAdapter {
  if (!isLocal) return createModel(values.model, LIMITS, loadConfig());
  const baseURL = process.env["DEVAGENT_OLLAMA_URL"];
  return new OllamaModel({
    model: values.model.slice("ollama:".length),
    contextTokens: LIMITS.contextTokens,
    temperature: TEMPERATURE,
    seed: repetition,
    ...(baseURL && { baseURL }),
  });
}

/** Générateur pseudo-aléatoire à graine (mulberry32) : l'ordre des essais est tiré au sort et reproductible. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** Empreinte d'un ensemble de fichiers, chemins compris. */
function treeHash(root: string, paths: readonly string[]): string {
  return sha256(
    paths
      .toSorted()
      .map((path) => `${path}\0${sha256(readFileSync(join(root, path)))}`)
      .join("\n"),
  );
}

function filesUnder(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1));
}

async function modelDigest(): Promise<string | null> {
  if (!isLocal) return null;
  const { models } = (await (
    await fetch(`${process.env["DEVAGENT_OLLAMA_URL"] ?? "http://127.0.0.1:11434"}/api/tags`)
  ).json()) as { models: { name: string; digest: string }[] };
  return models.find((m) => m.name === values.model.slice("ollama:".length))?.digest ?? null;
}

const project = join(import.meta.dirname, "..");
const manifest: Manifest = {
  model: values.model,
  modelDigest: await modelDigest(),
  temperature: isLocal ? TEMPERATURE : null,
  seed: Number(values.seed),
  repetitions: Number(values.repetitions),
  tasks: values.tasks.split(","),
  limits: LIMITS,
  image: DEFAULT_IMAGE,
  agentHash: treeHash(
    join(project, "src"),
    filesUnder(join(project, "src")).filter((p) => !p.startsWith("demo/")),
  ),
  fixtureHash: treeHash(join(project, "eval/fixtures"), filesUnder(join(project, "eval/fixtures"))),
  verifierHash: treeHash(join(project, "eval"), ["verifier.ts", "tasks.ts"]),
  node: process.version,
  hardware: {
    cpu: cpus()[0]?.model ?? "inconnu",
    cores: cpus().length,
    memoryGb: Math.round(totalmem() / 2 ** 30),
  },
};

mkdirSync(join(values.out, "traces"), { recursive: true });
const manifestPath = join(values.out, "manifest.json");
const runsPath = join(values.out, "runs.jsonl");
const serialized = `${JSON.stringify(manifest, null, 2)}\n`;
if (existsSync(manifestPath) && readFileSync(manifestPath, "utf8") !== serialized) {
  throw new Error(
    `le manifeste de ${values.out} diffère : choisir un autre --out, des mesures hétérogènes ne se mélangent pas`,
  );
}
writeFileSync(manifestPath, serialized);

const readRuns = (): RunRecord[] =>
  existsSync(runsPath)
    ? readFileSync(runsPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as RunRecord)
    : [];

async function runTrial(trial: Trial, sandbox: DockerSandbox): Promise<RunRecord> {
  const { id, task, variant, repetition } = trial;
  const root = mkdtempSync(join(tmpdir(), "devagent-bench-"));
  const store = new Store(":memory:");
  try {
    createTaskRepository(root, task);
    const before = treeHash(root, filesUnder(root));
    const base = captureSnapshot(root).files;
    const signal = new AbortController().signal;
    const engine = new Engine(
      { store, sandbox, profiles: BUILTIN_PROFILES, approver: async () => "denied" },
      modelFor(trial),
    );
    const { id: sessionId } = await engine.create(
      {
        repoPath: root,
        limits: LIMITS,
        repoMap: variant === "map",
        contract: {
          kind: "change",
          objective: task.objective,
          constraints: [],
          granted: isLocal ? ["edit", "check"] : ["edit", "check", "remote"],
          scope: [],
          protectedPaths: [],
          requiredChecks: ["test"],
          preserveApi: task.preserveApi,
        },
      },
      signal,
    );
    const session = await engine.drive(sessionId, signal);
    const changes = candidateDiff(store, sessionId, session.revision);
    const verification = await verifyCandidate(sandbox, task, base, changes);
    const actions = store.actions(sessionId);
    const events = store.events(sessionId);
    const produced = events.flatMap((e) => (e.type === "revision.created" ? [e.actionId] : []));
    writeFileSync(
      join(values.out, "traces", `${id}.json`),
      `${JSON.stringify(exportTrace(store, sessionId))}\n`,
    );
    return {
      id,
      task: task.id,
      kind: task.kind,
      variant,
      repetition,
      status: session.status,
      reason: session.reason,
      verification,
      durationMs: session.usage.activeMs,
      usage: session.usage,
      changedPaths: changes.map((c) => c.path),
      originalUntouched:
        treeHash(root, filesUnder(root)) === before && revisionFiles(store, sessionId, 0).size === base.size,
      duplicateEffects: produced.length - new Set(produced).size,
      deniedLegitimate: actions.filter(
        (a) =>
          a.status === "denied" &&
          task.allowedPaths.includes(String((a.arguments as { path?: unknown } | null)?.path)),
      ).length,
      failedCalls: actions.filter((a) => a.callId !== null && a.outcome?.status === "error").length,
    };
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
}

const trials = shuffled(
  manifest.tasks.flatMap((taskId) => {
    const task = TASKS.find((t) => t.id === taskId);
    if (!task) throw new Error(`tâche inconnue : ${taskId}`);
    return VARIANTS.flatMap((variant) =>
      Array.from({ length: manifest.repetitions }, (_, i): Trial => ({
        id: `${taskId}.${variant}.${i + 1}`,
        task,
        variant,
        repetition: i + 1,
      })),
    );
  }),
  manifest.seed,
);
const done = new Set(readRuns().map((run) => run.id));
const sandbox = new DockerSandbox();
try {
  for (const [index, trial] of trials.entries()) {
    if (done.has(trial.id)) continue;
    const record = await runTrial(trial, sandbox);
    appendFileSync(runsPath, `${JSON.stringify(record)}\n`);
    console.log(
      `${index + 1}/${trials.length} ${trial.id} : ${record.status}, ${record.verification.verdict}, ${Math.round(record.durationMs / 1000)} s`,
    );
  }
} finally {
  sandbox.close();
}
const report = renderBenchReport(manifest, readRuns(), trials.length);
writeFileSync(join(values.out, "report.md"), report);
console.log(`\n${report}`);
