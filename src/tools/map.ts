import { z } from "zod";
import type { Candidate } from "../candidate.ts";
import type { Session } from "../state.ts";
import { declaredSymbols, words } from "../symbols.ts";
import { byPath } from "../util.ts";
import type { HumanChange } from "../workspace/snapshot.ts";
import { sessionHumanChanges } from "./git.ts";
import { defineTool, ok } from "./tool.ts";

const MANIFESTS =
  /(^|\/)(package\.json|pyproject\.toml|go\.mod|Cargo\.toml|pom\.xml|build\.gradle(\.kts)?|tsconfig\.json|Makefile)$/;
const TESTS = /(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.[^/]+$|_test\.[^/]+$/;
const MAX_INDEXED_CHARS = 100_000;

interface MappedFile {
  path: string;
  score: number;
  symbols: string[];
  tags: string[];
}

/** Classe les fichiers selon leur proximité lexicale avec la tâche. */
export function rankFiles(
  candidate: Candidate,
  focus: string,
  human: ReadonlyMap<string, HumanChange> = new Map(),
): MappedFile[] {
  const wanted = words(focus);
  const entries = publicEntries(candidate);
  const files = candidate.paths.flatMap((path): MappedFile[] => {
    const text = candidate.text(path);
    if (text === undefined) return [];
    const symbols = declaredSymbols(path, text);
    const overlap = (value: string) => [...words(value)].filter((word) => wanted.has(word)).length;
    const change = human.get(path);
    const tags = [
      ...(MANIFESTS.test(path) ? ["manifeste"] : []),
      ...(entries.has(path) ? ["entrée publique"] : []),
      ...(TESTS.test(path) ? ["test"] : []),
      ...(change ? [`modification locale : ${change}`] : []),
    ];
    const score =
      4 * overlap(symbols.join(" ")) +
      3 * overlap(path) +
      overlap(text.slice(0, MAX_INDEXED_CHARS)) +
      (change ? 1 : 0);
    return [{ path, score, symbols, tags }];
  });
  return files.sort((a, b) => b.score - a.score || byPath(a.path, b.path));
}

function publicEntries(candidate: Candidate): Set<string> {
  const manifest = candidate.text("package.json");
  if (!manifest) return new Set();
  try {
    const { main, module, bin, exports } = JSON.parse(manifest) as Record<string, unknown>;
    const targets = JSON.stringify([main, module, bin, exports]).match(/[^"[\]{},:]+\.[cm]?[jt]s/g) ?? [];
    return new Set(targets.map((target) => target.replace(/^\.\//, "")));
  } catch {
    return new Set(); // manifeste invalide : la carte reste utile sans ses entrées
  }
}

/** Carte compacte : chemins classés, rôle de chaque fichier et symboles déclarés. */
export function renderMap(
  session: Session,
  candidate: Candidate,
  focus: string,
  maxFiles: number,
): { text: string; truncated: boolean } {
  const human = new Map(sessionHumanChanges(session, candidate).map((c) => [c.path, c.change]));
  const ranked = rankFiles(candidate, focus, human);
  const lines = ranked.slice(0, maxFiles).map(({ path, tags, symbols }) => {
    const labels = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
    const names = symbols.length > 0 ? ` : ${symbols.slice(0, 12).join(", ")}` : "";
    return `${path}${labels}${names}`;
  });
  const deleted = [...human]
    .filter(([, change]) => change === "deleted")
    .map(([path]) => `${path} [supprimé localement]`);
  const hidden = ranked.length - Math.min(ranked.length, maxFiles);
  const notes = hidden > 0 ? [`[${hidden} fichiers moins pertinents non affichés]`] : [];
  return {
    text: [
      `${candidate.paths.length} fichiers, du plus au moins proche de la tâche`,
      ...lines,
      ...deleted,
      ...notes,
    ].join("\n"),
    truncated: hidden > 0,
  };
}

export const repoMap = defineTool({
  name: "repo_map",
  description:
    "Carte compacte du dépôt : fichiers classés selon la tâche, manifestes, entrées publiques, tests, symboles, modifications locales.",
  schema: z.strictObject({
    focus: z
      .string()
      .max(500)
      .default("")
      .describe("Mots qui orientent le classement. Vide : l'objectif de la tâche"),
    maxFiles: z.number().int().min(1).max(200).default(40),
  }),
  plan({ focus, maxFiles }, { session, candidate }) {
    return {
      effect: { kind: "read", target: "la carte du candidat" },
      run: () => {
        const { text, truncated } = renderMap(
          session,
          candidate,
          focus || session.contract.objective,
          maxFiles,
        );
        return ok(text, {}, truncated);
      },
    };
  },
});
