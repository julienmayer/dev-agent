import { createHash } from "node:crypto";
import { AgentError } from "../errors.ts";
import { isSecretPath } from "../secrets.ts";
import { byPath } from "../util.ts";
import {
  commitEntries,
  headCommit,
  indexEntries,
  requireGitRoot,
  untrackedFiles,
  type GitEntry,
} from "./git.ts";
import {
  canonicalRoot,
  currentStamp,
  isUnder,
  normalizeRepoPath,
  pathKind,
  readRepoFile,
  type PathKind,
  type ReadFile,
  type RepoFile,
} from "./paths.ts";

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_FILES = 20_000;

export interface ExcludedPath {
  path: string;
  reason: string;
}

export type HumanChange = "modified" | "deleted" | "added";

/** Instantané B : les fichiers de travail tels qu'ils existent, modifications locales comprises. */
export interface Snapshot {
  root: string;
  head: string | null;
  files: Map<string, RepoFile>;
  excluded: ExcludedPath[];
}

/** Capture B sans toucher à l'index. S'arrête si la source change pendant la capture. */
export function captureSnapshot(repoPath: string, includeUntracked: readonly string[] = []): Snapshot {
  const root = canonicalRoot(repoPath);
  requireGitRoot(root);
  const admitted = includeUntracked.map(normalizeRepoPath);
  const listing = listCandidates(root, admitted);
  const { files, excluded } = readFiles(root, listing.paths);
  assertUnchanged(root, admitted, listing, files);
  return {
    root,
    head: listing.head,
    files,
    excluded: [...listing.excluded, ...excluded].sort((a, b) => byPath(a.path, b.path)),
  };
}

function readFiles(
  root: string,
  paths: readonly string[],
): { files: Map<string, ReadFile>; excluded: ExcludedPath[] } {
  const files = new Map<string, ReadFile>();
  const excluded: ExcludedPath[] = [];
  let total = 0;
  for (const path of paths) {
    const kind = pathKind(root, path);
    if (kind === "missing") continue; // supprimé dans l'arbre de travail
    const result = exclusionReason(path, kind) ?? readOrExclude(root, path);
    if (typeof result === "string") {
      excluded.push({ path, reason: result });
      continue;
    }
    total += result.content.length;
    if (total > MAX_TOTAL_BYTES) {
      throw new AgentError("repository_too_large", "le dépôt dépasse la taille maximale capturable");
    }
    files.set(path, result);
  }
  return { files, excluded };
}

const EXCLUDING_ERRORS = new Set(["symlink", "too_large", "special_file"]);

/** Contenu du fichier, ou motif de son exclusion. */
function readOrExclude(root: string, path: string): ReadFile | string {
  try {
    return readRepoFile(root, path, MAX_FILE_BYTES);
  } catch (error) {
    if (error instanceof AgentError && EXCLUDING_ERRORS.has(error.code)) return error.message;
    throw error;
  }
}

interface Listing {
  head: string | null;
  index: string;
  paths: string[];
  excluded: ExcludedPath[];
}

function listCandidates(root: string, admitted: readonly string[]): Listing {
  const entries = indexEntries(root);
  const excluded: ExcludedPath[] = [];
  const paths = new Set<string>();
  for (const { mode, path } of entries) {
    if (mode === "160000") excluded.push({ path, reason: "sous-module" });
    else paths.add(path);
  }
  for (const path of untrackedFiles(root)) {
    if (admitted.some((prefix) => isUnder(path, prefix))) paths.add(path);
    else excluded.push({ path, reason: "non suivi, à admettre avec --include" });
  }
  if (paths.size > MAX_FILES) throw new AgentError("repository_too_large", `plus de ${MAX_FILES} fichiers`);
  return {
    head: headCommit(root),
    index: entries.map((e) => `${e.mode} ${e.object} ${e.path}`).join("\0"),
    paths: [...paths].sort(byPath),
    excluded,
  };
}

function exclusionReason(path: string, kind: PathKind): string | undefined {
  if (!isCanonical(path)) return "chemin refusé";
  if (isSecretPath(path)) return "fichier sensible";
  if (kind === "symlink") return "lien symbolique";
  return kind === "file" ? undefined : "fichier spécial";
}

function isCanonical(path: string): boolean {
  try {
    return normalizeRepoPath(path) === path;
  } catch {
    return false;
  }
}

function assertUnchanged(
  root: string,
  admitted: readonly string[],
  before: Listing,
  files: ReadonlyMap<string, ReadFile>,
): void {
  const after = listCandidates(root, admitted);
  const moved =
    after.head !== before.head ||
    after.index !== before.index ||
    after.paths.join("\0") !== before.paths.join("\0") ||
    [...files].some(([path, { stamp }]) => currentStamp(root, path) !== stamp);
  if (moved) {
    throw new AgentError(
      "source_changed",
      "le dépôt a changé pendant la capture, relancer la commande",
      "transient",
    );
  }
}

/** Identifiant Git d'un contenu, calculé sans exécuter de filtre du dépôt. */
function blobObjectId(content: Uint8Array, like: string): string {
  return createHash(like.length === 64 ? "sha256" : "sha1")
    .update(`blob ${content.length}\0`)
    .update(content)
    .digest("hex");
}

export interface ChangedPath {
  path: string;
  change: HumanChange;
  /** Version du commit de référence, absente pour un fichier ajouté. */
  committed?: GitEntry;
}

/** Travail humain présent dans B : différence entre le commit de référence et l'instantané. */
export function humanChanges(
  root: string,
  head: string | null,
  excluded: readonly ExcludedPath[],
  contents: ReadonlyMap<string, Uint8Array>,
): ChangedPath[] {
  const committed = new Map((head ? commitEntries(root, head) : []).map((entry) => [entry.path, entry]));
  const hidden = new Set(excluded.map((e) => e.path));
  const changes: ChangedPath[] = [];
  for (const [path, content] of contents) {
    const entry = committed.get(path);
    if (!entry) changes.push({ path, change: "added" });
    else if (blobObjectId(content, entry.object) !== entry.object)
      changes.push({ path, change: "modified", committed: entry });
  }
  for (const [path, entry] of committed) {
    if (!contents.has(path) && !hidden.has(path)) changes.push({ path, change: "deleted", committed: entry });
  }
  return changes.sort((a, b) => byPath(a.path, b.path));
}
