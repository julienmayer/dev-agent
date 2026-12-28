import { z } from "zod";
import { revisionFiles } from "../candidate.ts";
import { describeOutcome, runCheck, type CheckOutcome } from "../checks.ts";
import { AgentError } from "../errors.ts";
import type { ToolOutcome } from "../state.ts";
import { normalizeRepoPath } from "../workspace/paths.ts";
import { containerName, defineTool, ok } from "./tool.ts";

export const runCheckTool = defineTool({
  name: "run_check",
  description: "Lance un profil de contrôle connu sur le candidat, dans un conteneur isolé sans réseau.",
  schema: z.strictObject({
    profile: z.string().default("test").describe("Nom du profil"),
    targets: z
      .array(z.string())
      .max(20)
      .default([])
      .describe("Fichiers de test précis. Vide pour toute la suite"),
  }),
  plan({ profile: name, targets: requested }, { store, session, candidate, sandbox, profiles }) {
    const profile = Object.hasOwn(profiles, name) ? profiles[name] : undefined;
    if (!profile) {
      throw new AgentError(
        "unknown_profile",
        `profil inconnu : ${name}. Disponibles : ${Object.keys(profiles).join(", ")}`,
      );
    }
    const targets = requested.map(normalizeRepoPath);
    const { revision } = candidate;
    return {
      effect: { kind: "check", profile: name, image: profile.image, argv: profile.argv, targets, revision },
      run: async ({ actionId, signal }) => {
        const files = revisionFiles(store, session.id, revision);
        const outcome = await runCheck(sandbox, {
          name: containerName(actionId),
          profile,
          targets,
          files,
          signal,
        });
        const { outcome: base } = ok(
          describeOutcome(name, outcome),
          { profile: name, verdict: outcome.verdict, revision },
          outcome.truncated,
        );
        return {
          outcome: { ...base, ...statusOf(outcome) },
          commit: () =>
            void store.addEvidence({ sessionId: session.id, revision, profile: name, targets, outcome }),
        };
      },
    };
  },
});

/** Un test en échec est une observation réussie ; un contrôle qui n'a pas pu avoir lieu est une erreur. */
function statusOf(outcome: CheckOutcome): Pick<ToolOutcome, "status" | "code"> {
  if (outcome.verdict === "cancelled") return { status: "cancelled", code: "cancelled" };
  if (outcome.verdict === "unavailable" || outcome.verdict === "infrastructure_error") {
    return { status: "error", code: outcome.verdict };
  }
  return { status: "ok" };
}
