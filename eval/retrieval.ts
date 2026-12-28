import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Candidate } from "../src/candidate.ts";
import { searchPassages, type Passage } from "../src/knowledge.ts";
import { DEFAULT_LIMITS } from "../src/state.ts";
import { Store } from "../src/store.ts";
import { rankFiles } from "../src/tools/map.ts";
import { ripgrep } from "../src/tools/search.ts";
import { captureSnapshot } from "../src/workspace/snapshot.ts";
import { QUESTIONS } from "./questions.ts";
import { createTaskRepository, TASKS } from "./tasks.ts";

/** Compare les méthodes de localisation sur les mêmes questions. Usage : npm run eval:retrieval [-- modèle] */
const OLLAMA = process.env["DEVAGENT_OLLAMA_URL"] ?? "http://127.0.0.1:11434";
const embeddingModel = process.argv[2] ?? "embeddinggemma";
const TOP = 5;

type Method = (question: string) => Promise<string[]> | string[];
interface Row {
  method: string;
  kind: string;
  questions: number;
  recallAt1: number;
  recallAt5: number;
  meanMs: number;
  storageBytes: number;
  meanResultTokens: number;
}

/** Ordre décroissant de termes distincts trouvés : ce qu'un agent obtient en cherchant chaque mot. */
async function literalRanking(directory: string, question: string): Promise<string[]> {
  const terms = [...new Set(question.match(/[\p{L}\p{N}_]{4,}/gu) ?? [])];
  const hits = new Map<string, number>();
  for (const term of terms) {
    const paths = new Set((await ripgrep(directory, term, { ignoreCase: true })).map((m) => m.path));
    for (const path of paths) hits.set(path, (hits.get(path) ?? 0) + 1);
  }
  return [...hits].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([path]) => path);
}

async function embed(input: string[]): Promise<number[][]> {
  const response = await fetch(`${OLLAMA}/api/embed`, {
    method: "POST",
    body: JSON.stringify({ model: embeddingModel, input }),
  });
  if (!response.ok) throw new Error(`embeddings indisponibles : HTTP ${response.status}`);
  return ((await response.json()) as { embeddings: number[][] }).embeddings;
}

const dot = (a: readonly number[], b: readonly number[]): number =>
  a.reduce((sum, x, i) => sum + x * b[i]!, 0);

/** Fusion des rangs réciproques. */
function fuse(...rankings: string[][]): string[] {
  const scores = new Map<string, number>();
  for (const ranking of rankings) {
    ranking.forEach((path, rank) => scores.set(path, (scores.get(path) ?? 0) + 1 / (60 + rank)));
  }
  return [...scores].sort((a, b) => b[1] - a[1]).map(([path]) => path);
}

const root = mkdtempSync(join(tmpdir(), "devagent-retrieval-"));
const store = new Store(":memory:");
try {
  createTaskRepository(root, { ...TASKS[0]!, breakage: [], humanEdits: [] });
  const snapshot = captureSnapshot(root);
  const session = store.createSession({
    repoPath: snapshot.root,
    contract: {
      kind: "question",
      objective: "",
      constraints: [],
      granted: [],
      scope: [],
      protectedPaths: [],
      requiredChecks: [],
      preserveApi: false,
    },
    config: {
      model: "aucun",
      limits: DEFAULT_LIMITS,
      repoMap: true,
      head: snapshot.head,
      excluded: snapshot.excluded,
    },
    files: snapshot.files,
  });
  const candidate = new Candidate(store, session.id);
  const directory = candidate.searchDirectory();
  const passages: Passage[] = candidate.paths.map((path) => ({ path, line: 1, text: candidate.text(path)! }));
  const corpusBytes = passages.reduce((sum, p) => sum + Buffer.byteLength(p.text), 0);

  const bm25: Method = (q) => searchPassages(passages, q, 20).map((p) => p.path);
  const methods: { name: string; storageBytes: number; rank: Method }[] = [
    { name: "ripgrep (termes)", storageBytes: 0, rank: (q) => literalRanking(directory, q) },
    {
      name: "carte (symboles)",
      storageBytes: 0,
      rank: (q) =>
        rankFiles(candidate, q)
          .filter((f) => f.score > 0)
          .map((f) => f.path),
    },
    { name: "FTS5 BM25", storageBytes: corpusBytes, rank: bm25 },
  ];
  let note = "";
  try {
    const vectors = await embed(passages.map((p) => `title: ${p.path} | text: ${p.text}`));
    const storageBytes = vectors.length * vectors[0]!.length * 4;
    const semantic = async (q: string) => {
      const [query] = await embed([`task: search result | query: ${q}`]);
      return passages
        .map((p, i) => [p.path, dot(query!, vectors[i]!)] as const)
        .sort((a, b) => b[1] - a[1])
        .map(([path]) => path);
    };
    methods.push(
      { name: `embeddings (${embeddingModel})`, storageBytes, rank: semantic },
      {
        name: "fusion BM25 + embeddings",
        storageBytes: corpusBytes + storageBytes,
        rank: async (q) => fuse(await bm25(q), (await semantic(q)).slice(0, 20)),
      },
    );
  } catch (error) {
    note = `Embeddings non mesurés : ${String(error)}`;
  }

  const rows: Row[] = [];
  const details: Record<string, Record<string, number | null>> = {};
  for (const { name, storageBytes, rank } of methods) {
    await rank("échauffement"); // exclut le chargement du modèle et des fichiers
    const results = [];
    for (const question of QUESTIONS) {
      const started = performance.now();
      const ranking = await rank(question.text);
      const ms = performance.now() - started;
      const position = ranking.findIndex((path) => question.files.includes(path));
      const tokens = ranking
        .slice(0, TOP)
        .reduce((sum, path) => sum + Math.ceil(Buffer.byteLength(candidate.text(path)!) / 3), 0);
      results.push({ question, ms, tokens, position });
      (details[question.id] ??= {})[name] = position === -1 ? null : position + 1;
    }
    for (const kind of ["identifier", "business"] as const) {
      const group = results.filter((r) => r.question.kind === kind);
      const mean = (pick: (r: (typeof group)[number]) => number) =>
        group.reduce((sum, r) => sum + pick(r), 0) / group.length;
      rows.push({
        method: name,
        kind,
        questions: group.length,
        recallAt1: mean((r) => Number(r.position === 0)),
        recallAt5: mean((r) => Number(r.position >= 0 && r.position < TOP)),
        meanMs: mean((r) => r.ms),
        storageBytes,
        meanResultTokens: mean((r) => r.tokens),
      });
    }
  }
  candidate.close();
  console.table(
    rows.map((r) => ({
      ...r,
      recallAt1: r.recallAt1.toFixed(2),
      recallAt5: r.recallAt5.toFixed(2),
      meanMs: r.meanMs.toFixed(1),
      meanResultTokens: Math.round(r.meanResultTokens),
    })),
  );
  console.table(details);
  if (note) console.log(note);
  const out = join(import.meta.dirname, "results");
  mkdirSync(out, { recursive: true });
  writeFileSync(
    join(out, "retrieval.json"),
    `${JSON.stringify({ corpusFiles: passages.length, corpusBytes, embeddingModel, note, rows, rankOfExpectedFile: details, questions: QUESTIONS }, null, 2)}\n`,
  );
} finally {
  store.close();
  rmSync(root, { recursive: true, force: true });
}
