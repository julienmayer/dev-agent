import { z } from "zod";
import { AgentError } from "../errors.ts";
import { isSecretPath, redact, REDACTED } from "../secrets.ts";
import { sha256 } from "../util.ts";
import { filePatch } from "../workspace/diff.ts";
import { normalizeRepoPath } from "../workspace/paths.ts";
import { defineTool, ok, VERSION_LENGTH, versionOf, type ToolContext, type ToolPlan } from "./tool.ts";

const MAX_CONTENT = 200_000;

const versionSchema = z
  .string()
  .regex(new RegExp(`^[0-9a-f]{${VERSION_LENGTH},64}$`))
  .describe("Version affichée par read_file");

export const editFile = defineTool({
  name: "edit_file",
  description: "Remplace un fragment unique d'un fichier de la copie. Exige la version donnée par read_file.",
  schema: z.strictObject({
    path: z.string(),
    version: versionSchema,
    oldText: z
      .string()
      .min(1)
      .max(MAX_CONTENT)
      .describe("Fragment exact, présent une seule fois, sans les numéros de ligne"),
    newText: z.string().max(MAX_CONTENT).describe("Texte de remplacement"),
  }),
  plan({ path: requested, version, oldText, newText }, context) {
    const path = normalizeRepoPath(requested);
    const text = readVersion(context, path, version);
    // Un fichier CRLF reste CRLF même si le modèle écrit des fins de ligne simples.
    const crlf = /\r\n/.test(text) && !/[^\r]\n/.test(text);
    const adapt = (fragment: string) => (crlf ? fragment.replace(/\r?\n/g, "\r\n") : fragment);
    const before = adapt(oldText);
    const first = text.indexOf(before);
    if (first === -1) {
      const numbered = /^\s*\d+\| /m.test(oldText) ? " (retirer les numéros de ligne)" : "";
      throw new AgentError("fragment_not_found", `fragment absent de ${path}${numbered}`);
    }
    if (text.indexOf(before, first + 1) !== -1) {
      throw new AgentError(
        "fragment_not_unique",
        `fragment présent plusieurs fois dans ${path} : ajouter du contexte`,
      );
    }
    const next = text.slice(0, first) + adapt(newText) + text.slice(first + before.length);
    if (next === text) throw new AgentError("no_change", "le remplacement est identique au fragment");
    return planWrite(context, path, text, next);
  },
});

export const createFile = defineTool({
  name: "create_file",
  description:
    "Crée un nouveau fichier dans la copie, par exemple un test de régression. Refuse d'écraser un fichier existant.",
  schema: z.strictObject({ path: z.string(), content: z.string().min(1).max(MAX_CONTENT) }),
  plan({ path: requested, content }, context) {
    const path = normalizeRepoPath(requested);
    if (isSecretPath(path)) throw new AgentError("secret_path", `chemin réservé aux secrets : ${path}`);
    const { tree, paths } = context.candidate;
    const occupied = tree[path] || context.session.config.excluded.some((e) => e.path === path);
    if (occupied) {
      throw new AgentError("already_exists", `${path} existe déjà : utiliser read_file puis edit_file`);
    }
    if (paths.some((p) => p.startsWith(`${path}/`) || path.startsWith(`${p}/`))) {
      throw new AgentError(
        "path_conflict",
        `${path} entre en conflit avec un fichier ou un répertoire existant`,
      );
    }
    return planWrite(context, path, undefined, content);
  },
});

export const deleteFile = defineTool({
  name: "delete_file",
  description: "Supprime un fichier de la copie. Exige la version donnée par read_file.",
  schema: z.strictObject({ path: z.string(), version: versionSchema }),
  plan({ path: requested, version }, context) {
    const path = normalizeRepoPath(requested);
    return planWrite(context, path, readVersion(context, path, version), undefined);
  },
});

/** Une écriture se fonde sur la version courante du fichier, jamais sur une lecture dépassée. */
function readVersion({ candidate }: ToolContext, path: string, version: string): string {
  const { text, hash } = candidate.read(path);
  if (hash.startsWith(version)) return text;
  throw new AgentError(
    "version_conflict",
    `${path} est à la version ${versionOf(hash)}, pas ${version} : relire le fichier`,
  );
}

/** Secrets reconnus dans un texte. Une valeur expurgée réécrite telle quelle corromprait le fichier : elle compte aussi. */
function countSecrets(text: string): number {
  return redact(text).split(REDACTED).length - 1;
}

function planWrite(
  { store, session, candidate }: ToolContext,
  path: string,
  before: string | undefined,
  after: string | undefined,
): ToolPlan {
  const { revision } = candidate;
  const afterHash = after === undefined ? null : sha256(after);
  const preview = filePatch(path, before, after);
  const state = afterHash === null ? "supprimé" : `nouvelle version ${versionOf(afterHash)}`;
  return {
    effect: {
      kind: "edit",
      path,
      beforeHash: before === undefined ? null : sha256(before),
      afterHash,
      revision,
      addsSecret: countSecrets(after ?? "") > countSecrets(before ?? ""),
      preview,
    },
    run: ({ actionId }) => ({
      ...ok(`${path} · ${state} · révision ${revision + 1}\n${preview}`, {
        path,
        hash: afterHash ?? "",
        revision: revision + 1,
      }),
      commit: () => {
        store.addRevision(
          session.id,
          revision,
          path,
          after === undefined ? null : Buffer.from(after),
          actionId,
        );
        // Postcondition : la révision enregistrée contient exactement le contenu annoncé.
        if ((store.tree(session.id, revision + 1)[path]?.hash ?? null) !== afterHash) {
          throw new AgentError(
            "postcondition_failed",
            `le contenu enregistré de ${path} diffère du contenu attendu`,
          );
        }
      },
    }),
  };
}
