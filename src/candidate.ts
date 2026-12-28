import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AgentError } from "./errors.ts";
import type { Tree } from "./state.ts";
import type { Store } from "./store.ts";
import { byPath, decodeText } from "./util.ts";
import { filePatch, type FileChange } from "./workspace/diff.ts";
import type { RepoFile } from "./workspace/paths.ts";

export interface TextFile {
  text: string;
  hash: string;
}

/** Vue du candidat C à sa révision courante. Le dépôt original n'est jamais relu. */
export class Candidate {
  readonly sessionId: string;
  private readonly store: Store;
  private cached: { revision: number; tree: Tree } | undefined;
  private exported: { revision: number; directory: string } | undefined;

  constructor(store: Store, sessionId: string) {
    this.store = store;
    this.sessionId = sessionId;
  }

  get revision(): number {
    return this.store.session(this.sessionId).revision;
  }

  get tree(): Tree {
    const { revision } = this;
    if (this.cached?.revision !== revision) {
      this.cached = { revision, tree: this.store.tree(this.sessionId, revision) };
    }
    return this.cached.tree;
  }

  get paths(): string[] {
    return Object.keys(this.tree).sort(byPath);
  }

  /** Texte d'un fichier, ou `undefined` pour un contenu binaire. */
  text(path: string): string | undefined {
    const entry = this.tree[path];
    return entry && decodeText(this.store.blob(entry.hash));
  }

  read(path: string): TextFile {
    const entry = this.tree[path];
    if (!entry) {
      const { excluded } = this.store.session(this.sessionId).config;
      const reason = excluded.find((e) => e.path === path)?.reason;
      throw new AgentError(
        "not_found",
        reason ? `fichier exclu (${reason}) : ${path}` : `fichier absent du candidat : ${path}`,
      );
    }
    const text = this.text(path);
    if (text === undefined) throw new AgentError("binary_file", `contenu binaire ou non UTF-8 : ${path}`);
    return { text, hash: entry.hash };
  }

  /** Contenus de l'instantané initial B. */
  baseContents(): Map<string, Uint8Array> {
    const tree = this.store.tree(this.sessionId, 0);
    return new Map(Object.entries(tree).map(([path, entry]) => [path, this.store.blob(entry.hash)]));
  }

  /** Copie en lecture sur l'hôte, pour ripgrep uniquement. Rien n'y est exécuté. */
  searchDirectory(): string {
    const { revision } = this;
    if (this.exported?.revision === revision) return this.exported.directory;
    this.close();
    const directory = mkdtempSync(join(tmpdir(), "devagent-search-"));
    this.exported = { revision, directory };
    for (const [path, file] of revisionFiles(this.store, this.sessionId, revision)) {
      const target = join(directory, ...path.split("/"));
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, file.content, { mode: 0o600 });
    }
    return directory;
  }

  close(): void {
    if (this.exported) rmSync(this.exported.directory, { recursive: true, force: true });
    this.exported = undefined;
  }
}

/** Fichiers d'une révision, prêts à être copiés dans un environnement jetable. */
export function revisionFiles(store: Store, sessionId: string, revision: number): Map<string, RepoFile> {
  const tree = store.tree(sessionId, revision);
  return new Map(
    Object.entries(tree).map(([path, entry]) => [
      path,
      { content: store.blob(entry.hash), executable: entry.executable },
    ]),
  );
}

/** Diff du candidat, par défaut depuis l'instantané B (révision 0). */
export function candidateDiff(store: Store, sessionId: string, revision: number, from = 0): FileChange[] {
  const base = store.tree(sessionId, from);
  const candidate = store.tree(sessionId, revision);
  const textOf = (hash: string | undefined) =>
    hash === undefined ? undefined : (decodeText(store.blob(hash)) ?? "[contenu binaire]");
  const changes: FileChange[] = [];
  for (const path of [...new Set([...Object.keys(base), ...Object.keys(candidate)])].sort(byPath)) {
    const before = base[path]?.hash;
    const after = candidate[path]?.hash;
    if (before === after) continue;
    changes.push({
      path,
      kind: before === undefined ? "added" : after === undefined ? "deleted" : "modified",
      patch: filePatch(path, textOf(before), textOf(after)),
    });
  }
  return changes;
}
