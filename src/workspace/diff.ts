import { applyPatch, createTwoFilesPatch } from "diff";
import { AgentError } from "../errors.ts";

export interface FileChange {
  path: string;
  kind: "added" | "modified" | "deleted";
  patch: string;
}

/** Diff unifié entre deux contenus. `undefined` représente un fichier absent. */
export function filePatch(path: string, before: string | undefined, after: string | undefined): string {
  return createTwoFilesPatch(
    before === undefined ? "/dev/null" : `a/${path}`,
    after === undefined ? "/dev/null" : `b/${path}`,
    before ?? "",
    after ?? "",
    undefined,
    undefined,
    { context: 3 },
  ).replace(/^=+\n/, "");
}

/** Applique un patch strictement : tout contexte divergent est un conflit. */
export function applyStrict(before: string, patch: string): string {
  const result = applyPatch(before, patch, { fuzzFactor: 0, autoConvertLineEndings: false });
  if (result === false) throw new AgentError("patch_conflict", "le patch ne s'applique pas à cette version");
  return result;
}

export function renderDiff(changes: readonly FileChange[]): string {
  return changes.map((change) => change.patch).join("");
}
