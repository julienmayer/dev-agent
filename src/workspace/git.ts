import { execFileSync } from "node:child_process";
import { AgentError } from "../errors.ts";

/**
 * Accès Git en lecture seule sur un dépôt non fiable.
 *
 * La configuration locale d'un dépôt peut déclencher des programmes (filtres,
 * fsmonitor, hooks, textconv, gpg, transport de clone partiel). On n'appelle donc
 * que des commandes de plomberie qui ne comparent jamais l'arbre de travail, et on
 * neutralise les réglages restants. Les comparaisons sont faites par DevAgent.
 */
const HARDENED_CONFIG = [
  "core.fsmonitor=false",
  "core.hooksPath=/dev/null",
  "core.untrackedCache=false",
  "protocol.allow=never",
  "log.showSignature=false",
].flatMap((setting) => ["-c", setting]);

function git(root: string, args: readonly string[], input?: string): Buffer {
  try {
    return execFileSync(
      "git",
      ["--no-pager", ...HARDENED_CONFIG, "-C", root, `--work-tree=${root}`, ...args],
      {
        env: {
          PATH: process.env["PATH"] ?? "",
          LC_ALL: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_OPTIONAL_LOCKS: "0",
          GIT_NO_LAZY_FETCH: "1",
          GIT_TERMINAL_PROMPT: "0",
          GIT_NO_REPLACE_OBJECTS: "1",
        },
        maxBuffer: 256 * 1024 * 1024,
        timeout: 30_000,
        stdio: ["pipe", "pipe", "pipe"],
        input: input ?? "",
      },
    );
  } catch (error) {
    const stderr = String((error as { stderr?: Buffer }).stderr ?? "").trim();
    throw new AgentError("git_failed", `git ${args[0]} a échoué : ${stderr || String(error)}`, "permanent", {
      cause: error,
    });
  }
}

const splitNul = (output: Buffer): string[] => output.toString("utf8").split("\0").filter(Boolean);

export function requireGitRoot(root: string): void {
  if (git(root, ["rev-parse", "--is-inside-work-tree"]).toString().trim() !== "true") {
    throw new AgentError("not_a_repository", `${root} n'est pas un arbre de travail Git`);
  }
  if (git(root, ["rev-parse", "--show-prefix"]).toString().trim() !== "") {
    throw new AgentError("not_a_root", `${root} n'est pas la racine du dépôt Git`);
  }
}

/** Commit courant, ou `null` si le dépôt n'en a encore aucun. */
export function headCommit(root: string): string | null {
  try {
    return git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).toString().trim() || null;
  } catch {
    return null;
  }
}

export interface GitEntry {
  mode: string;
  object: string;
  path: string;
}

/** Entrées de l'index : elles définissent les fichiers suivis. */
export function indexEntries(root: string): GitEntry[] {
  return splitNul(git(root, ["ls-files", "--stage", "-z"])).map((line) => {
    const tab = line.indexOf("\t");
    const [mode = "", object = ""] = line.slice(0, tab).split(" ");
    return { mode, object, path: line.slice(tab + 1) };
  });
}

export function commitEntries(root: string, commit: string): GitEntry[] {
  return splitNul(git(root, ["ls-tree", "-r", "-z", "--full-tree", commit])).map((line) => {
    const tab = line.indexOf("\t");
    const [mode = "", , object = ""] = line.slice(0, tab).split(" ");
    return { mode, object, path: line.slice(tab + 1) };
  });
}

export function untrackedFiles(root: string): string[] {
  return splitNul(git(root, ["ls-files", "--others", "--exclude-standard", "-z"]));
}

/** Contenu brut d'un objet, sans filtre ni conversion. */
export function readObject(root: string, object: string): Buffer {
  return git(root, ["cat-file", "blob", object]);
}

/** Historique borné à partir d'un commit figé. */
export function history(root: string, commit: string, limit: number, path?: string): string {
  const args = [
    "log",
    commit,
    `--max-count=${limit}`,
    "--no-show-signature",
    "--no-ext-diff",
    "--no-textconv",
    "--date=short",
    "--format=%h %ad %s",
  ];
  if (path) args.push("--", `:(literal)${path}`);
  return git(root, args).toString("utf8");
}
