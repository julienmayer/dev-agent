import { z } from "zod";
import { candidateDiff, type Candidate } from "../candidate.ts";
import { AgentError } from "../errors.ts";
import type { Session } from "../state.ts";
import { decodeText } from "../util.ts";
import { filePatch, renderDiff } from "../workspace/diff.ts";
import { history, readObject } from "../workspace/git.ts";
import { isUnder, normalizeRepoPath } from "../workspace/paths.ts";
import { humanChanges, type ChangedPath } from "../workspace/snapshot.ts";
import { defineTool, ok } from "./tool.ts";

/** Travail humain contenu dans B, par rapport au commit figé au démarrage. */
export function sessionHumanChanges(session: Session, candidate: Candidate): ChangedPath[] {
  const { head, excluded } = session.config;
  return humanChanges(session.repoPath, head, excluded, candidate.baseContents());
}

function humanDiff(session: Session, candidate: Candidate, under: string | undefined): string {
  const contents = candidate.baseContents();
  return sessionHumanChanges(session, candidate)
    .filter(({ path }) => !under || isUnder(path, under))
    .map(({ path, change, committed }) => {
      const before = committed && decodeText(readObject(session.repoPath, committed.object));
      const after = contents.get(path);
      return change !== "added" && before === undefined
        ? `${path} : binaire modifié\n`
        : filePatch(path, before, after && decodeText(after));
    })
    .join("");
}

export const gitInspect = defineTool({
  name: "git_inspect",
  description:
    "Inspection en lecture seule. status : modifications locales et du candidat. human_diff : travail humain non committé. candidate_diff : modifications de l'agent. log : historique.",
  schema: z.strictObject({
    view: z.enum(["status", "human_diff", "candidate_diff", "log"]),
    path: z.string().optional(),
    limit: z.number().int().min(1).max(50).default(15).describe("Nombre de commits pour log"),
  }),
  plan({ view, path: requested, limit }, { store, session, candidate }) {
    const under = requested === undefined ? undefined : normalizeRepoPath(requested);
    const agentChanges = () =>
      candidateDiff(store, session.id, candidate.revision).filter(
        ({ path }) => !under || isUnder(path, under),
      );
    return {
      effect: { kind: "read", target: `git ${view}${under ? ` ${under}` : ""}` },
      run: () => {
        switch (view) {
          case "status": {
            const human = sessionHumanChanges(session, candidate).map((c) => `local ${c.change} ${c.path}`);
            const agent = agentChanges().map((c) => `candidat ${c.kind} ${c.path}`);
            return ok([...human, ...agent].join("\n") || "aucune modification");
          }
          case "human_diff":
            return ok(humanDiff(session, candidate, under) || "aucune modification locale");
          case "candidate_diff":
            return ok(renderDiff(agentChanges()) || "aucune modification du candidat");
          case "log": {
            const { head } = session.config;
            if (!head) throw new AgentError("no_commit", "le dépôt n'a aucun commit");
            return ok(history(session.repoPath, head, limit, under) || "aucun commit pour ce chemin");
          }
        }
      },
    };
  },
});
