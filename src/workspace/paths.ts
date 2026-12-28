import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  type BigIntStats,
} from "node:fs";
import { join } from "node:path";
import { AgentError } from "../errors.ts";

/** Normalise un chemin fourni par le modèle ou l'utilisateur. Refuse toute sortie du dépôt. */
export function normalizeRepoPath(input: string): string {
  const parts = input.split("/").filter((part) => part !== "" && part !== ".");
  const problem = PATH_RULES.find(([, broken]) => broken(input, parts));
  if (problem) {
    throw new AgentError("invalid_path", `chemin refusé (${problem[0]}) : ${JSON.stringify(input)}`);
  }
  return parts.join("/");
}

type PathRule = [name: string, broken: (input: string, parts: readonly string[]) => boolean];

const PATH_RULES: readonly PathRule[] = [
  ["longueur", (input) => input === "" || input.length > 1024],
  ["caractère interdit", (input) => /[\0\\]/.test(input)],
  ["absolu", (input) => /^(\/|[a-z]:)/i.test(input)],
  ["vide", (_, parts) => parts.length === 0],
  ["traversée", (_, parts) => parts.includes("..")],
  ["métadonnées Git", (_, parts) => parts.some((part) => part.toLowerCase() === ".git")],
];

/** `prefix` désigne un fichier exact ou un répertoire. */
export function isUnder(path: string, prefix: string): boolean {
  const clean = prefix.replace(/\/+$/, "");
  return path === clean || path.startsWith(`${clean}/`);
}

export interface RepoFile {
  content: Uint8Array;
  executable: boolean;
}

export interface ReadFile extends RepoFile {
  /** Identité du fichier, pour détecter une modification concurrente. */
  stamp: string;
}

/**
 * Ouvre un fichier ordinaire sans suivre de lien, puis vérifie que le descripteur
 * obtenu correspond bien au chemin attendu : un lien substitué sur un répertoire
 * parent entre la vérification et l'ouverture est ainsi détecté.
 */
export function readRepoFile(root: string, path: string, maxBytes: number): ReadFile {
  const absolute = join(root, ...path.split("/"));
  const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (!opened.isFile()) throw new AgentError("special_file", `fichier non ordinaire : ${path}`);
    if (realpathSync(absolute) !== absolute) {
      throw new AgentError("symlink", `lien symbolique dans le chemin : ${path}`);
    }
    const current = statSync(absolute, { bigint: true });
    if (current.ino !== opened.ino || current.dev !== opened.dev) {
      throw new AgentError("source_changed", `fichier remplacé pendant la lecture : ${path}`, "transient");
    }
    if (opened.size > BigInt(maxBytes)) {
      throw new AgentError("too_large", `fichier trop volumineux : ${path}`);
    }
    return {
      content: readFileSync(fd),
      executable: (opened.mode & 0o111n) !== 0n,
      stamp: stampOf(opened),
    };
  } finally {
    closeSync(fd);
  }
}

function stampOf(stats: BigIntStats): string {
  return [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(":");
}

/** Identité actuelle d'un chemin, sans relire son contenu. */
export function currentStamp(root: string, path: string): string | undefined {
  const stats = lstatSync(join(root, ...path.split("/")), { bigint: true, throwIfNoEntry: false });
  return stats && stampOf(stats);
}

export type PathKind = "file" | "symlink" | "directory" | "special" | "missing";

export function pathKind(root: string, path: string): PathKind {
  const stats = lstatSync(join(root, ...path.split("/")), { throwIfNoEntry: false });
  if (!stats) return "missing";
  if (stats.isSymbolicLink()) return "symlink";
  if (stats.isFile()) return "file";
  return stats.isDirectory() ? "directory" : "special";
}

/** Racine canonique : les comparaisons de chemins réels en dépendent. */
export const canonicalRoot = (path: string): string => realpathSync(path);
