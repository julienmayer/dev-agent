import { z } from "zod";
import { revisionFiles } from "../candidate.ts";
import { AgentError } from "../errors.ts";
import type { SandboxResult } from "../sandbox/sandbox.ts";
import { containerName, defineTool, failure, ok, type ToolRun } from "./tool.ts";

const MAX_COMMAND_CHARS = 4_000;

export const runCommand = defineTool({
  name: "run_command",
  description:
    "Lance une commande shell sur une copie jetable du candidat, dans un conteneur isolé sans réseau : compiler, exécuter un script, inspecter. Les fichiers qu'elle écrit sont perdus : modifier le code avec les outils d'édition.",
  schema: z.strictObject({
    command: z
      .string()
      .trim()
      .min(1)
      .max(MAX_COMMAND_CHARS)
      .describe("Commande sh, depuis la racine du dépôt"),
    timeoutSeconds: z.number().int().min(1).max(600).default(120),
  }),
  plan({ command, timeoutSeconds }, { store, session, candidate, sandbox, commandImage: image }) {
    const { revision } = candidate;
    const timeoutMs = timeoutSeconds * 1000;
    return {
      effect: { kind: "command", command, image, timeoutMs, revision },
      run: async ({ actionId, signal }) => {
        const reason = await sandbox.unavailableReason(image);
        if (reason) throw new AgentError("unavailable", `commande non exécutée : ${reason}`);
        const result = await sandbox.run({
          name: containerName(actionId),
          image,
          files: revisionFiles(store, session.id, revision),
          argv: ["/bin/sh", "-c", command],
          timeoutMs,
          signal,
        });
        return describeResult(result);
      },
    };
  },
});

/** Un code de sortie non nul est une observation. Seule une exécution coupée est une erreur. */
function describeResult({ end, exitCode, stdout, stderr, truncated }: SandboxResult): ToolRun {
  const output = [stdout.trimEnd(), stderr.trim() && `--- stderr ---\n${stderr.trimEnd()}`]
    .filter(Boolean)
    .join("\n");
  if (end === "cancelled") return { outcome: failure("cancelled", "commande annulée", "cancelled") };
  if (end !== "exited") return { outcome: failure(end, `commande arrêtée (${end})\n${output}`) };
  return ok(
    `code de sortie ${exitCode}\n${output || "(aucune sortie)"}`,
    { exitCode: exitCode ?? -1 },
    truncated,
  );
}
