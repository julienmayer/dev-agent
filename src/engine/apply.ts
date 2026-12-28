import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { Candidate, candidateDiff } from "../candidate.ts";
import { AgentError } from "../errors.ts";
import type { Session, ToolOutcome } from "../state.ts";
import type { Store } from "../store.ts";
import { ok, type ToolPlan } from "../tools/tool.ts";
import { sha256 } from "../util.ts";
import { renderDiff, type FileChange } from "../workspace/diff.ts";
import { canonicalRoot, pathKind, readRepoFile } from "../workspace/paths.ts";
import { assessSession } from "./criteria.ts";
import { runAction } from "./execution.ts";
import { Runtime, type EngineDependencies } from "./runtime.ts";

const MAX_BYTES = 8 * 1024 * 1024;

interface FileWrite {
  path: string;
  beforeHash: string | null;
  /** `null` : fichier à supprimer. */
  afterHash: string | null;
}

/**
 * Applique le diff B vers C au dépôt original. Exige un accord distinct, compare les
 * empreintes à celles de B et s'arrête au premier conflit, avant toute écriture.
 */
export async function applyToOriginal(
  deps: EngineDependencies,
  sessionId: string,
  signal: AbortSignal,
): Promise<ToolOutcome> {
  const { store } = deps;
  const session = store.session(sessionId);
  if (["running", "reconciling", "awaiting_approval"].includes(session.status)) {
    throw new AgentError(
      "session_active",
      `la session est encore ${session.status} : la terminer ou l'annuler d'abord`,
    );
  }
  store.acquirePilot(sessionId);
  const candidate = new Candidate(store, sessionId);
  try {
    const pending = store
      .actions(sessionId)
      .find((a) => a.tool === "apply_original" && !a.outcome && a.revision === session.revision);
    const action =
      pending ??
      store.addAction({
        sessionId,
        turn: session.usage.turns,
        callId: null,
        tool: "apply_original",
        arguments: { revision: session.revision },
        revision: session.revision,
      });
    return await runAction(new Runtime(deps, candidate, signal), action, () =>
      planApply(deps, session, action.id),
    );
  } finally {
    store.releasePilot();
  }
}

function planApply({ store }: EngineDependencies, session: Session, actionId: string): ToolPlan {
  const root = canonicalRoot(session.repoPath);
  // Relancer une application déjà faite la constate au lieu de la refuser.
  const from = appliedRevision(store, session.id, session.revision - 1);
  const changes = candidateDiff(store, session.id, session.revision, from);
  if (changes.length === 0) throw new AgentError("no_change", "aucune modification à appliquer");
  const files = fileWrites(store, session, from, changes);
  const remaining = filesToWrite(root, files);
  const paths = files.map((file) => file.path);
  const receipt = {
    ...ok(`appliqué au dépôt original : ${paths.join(", ")}`, { files: files.length }),
    commit: () => store.append(session.id, { type: "original.applied", actionId, files: paths }),
  };
  return {
    effect: {
      kind: "apply",
      root,
      files,
      verified: isVerified(store, session),
      preview: renderDiff(changes),
    },
    ...(remaining.length === 0 && { alreadyDone: receipt }),
    run: () => {
      for (const file of remaining) writeChecked(root, file, store);
      return receipt;
    },
  };
}

/** Une conversation n'est jamais « réussie » : ce sont ses contrôles sur la révision finale qui comptent. */
function isVerified(store: Store, { id, status, contract }: Session): boolean {
  if (contract.kind !== "chat") return status === "succeeded";
  return contract.requiredChecks.length > 0 && assessSession(store, id).problems.length === 0;
}

/** Révision présente dans le dépôt original : la dernière appliquée, ou l'instantané initial. */
export function appliedRevision(store: Store, sessionId: string, upTo = Infinity): number {
  const applied = store
    .actions(sessionId)
    .findLast(
      ({ tool, outcome, revision }) =>
        tool === "apply_original" && outcome?.status === "ok" && revision <= upTo,
    );
  return applied?.revision ?? 0;
}

function fileWrites(
  store: Store,
  session: Session,
  from: number,
  changes: readonly FileChange[],
): FileWrite[] {
  const base = store.tree(session.id, from);
  const target = store.tree(session.id, session.revision);
  return changes.map(({ path }) => ({
    path,
    beforeHash: base[path]?.hash ?? null,
    afterHash: target[path]?.hash ?? null,
  }));
}

/** Fichiers encore dans leur état initial. Un seul conflit suffit à tout arrêter. */
function filesToWrite(root: string, files: readonly FileWrite[]): FileWrite[] {
  const conflicts = files.filter((file) => observe(root, file) === "conflict").map((file) => file.path);
  if (conflicts.length > 0) {
    throw new AgentError(
      "apply_conflict",
      `modifiés depuis l'instantané, rien n'a été écrit : ${conflicts.join(", ")}`,
    );
  }
  return files.filter((file) => observe(root, file) === "before");
}

function writeChecked(root: string, file: FileWrite, store: Store): void {
  if (observe(root, file) !== "before") {
    throw new AgentError("apply_conflict", `${file.path} a changé pendant l'application`);
  }
  if (file.afterHash === null) unlinkSync(destinationOf(root, file.path));
  else writeAtomic(root, file.path, store.blob(file.afterHash), file.beforeHash === null);
  if (observe(root, file) !== "after") {
    throw new AgentError("postcondition_failed", `${file.path} n'a pas le contenu attendu après écriture`);
  }
}

function observe(root: string, { path, beforeHash, afterHash }: FileWrite): "before" | "after" | "conflict" {
  switch (pathKind(root, path)) {
    case "missing":
      return afterHash === null ? "after" : beforeHash === null ? "before" : "conflict";
    case "file": {
      const hash = sha256(readRepoFile(root, path, MAX_BYTES).content);
      return hash === afterHash ? "after" : hash === beforeHash ? "before" : "conflict";
    }
    default:
      return "conflict";
  }
}

/**
 * Écrit à côté puis bascule : une coupure laisse l'ancien ou le nouveau fichier, jamais un mélange.
 */
function writeAtomic(root: string, path: string, content: Uint8Array, mustCreate: boolean): void {
  mkdirSync(dirname(join(root, ...path.split("/"))), { recursive: true });
  const destination = destinationOf(root, path);
  const executable = !mustCreate && (lstatSync(destination).mode & 0o100) !== 0;
  const mode = executable ? 0o755 : 0o644;
  const temporary = join(dirname(destination), `.devagent-${randomBytes(6).toString("hex")}.tmp`);
  const fd = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    writeFileSync(fd, content);
    fchmodSync(fd, mode);
    fsyncSync(fd);
    if (mustCreate) {
      linkSync(temporary, destination); // échoue si un fichier est apparu entre-temps
    } else {
      renameSync(temporary, destination);
    }
  } finally {
    closeSync(fd);
    try {
      unlinkSync(temporary);
    } catch {
      // déjà renommé
    }
  }
}

/** Emplacement réel d'un fichier, dont aucun répertoire parent n'est un lien. */
function destinationOf(root: string, path: string): string {
  const destination = join(root, ...path.split("/"));
  const directory = dirname(destination);
  if (realpathSync(directory) !== directory) {
    throw new AgentError("symlink", `lien symbolique dans le chemin : ${path}`);
  }
  return destination;
}
