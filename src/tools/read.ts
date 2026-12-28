import { z } from "zod";
import { AgentError } from "../errors.ts";
import { normalizeRepoPath } from "../workspace/paths.ts";
import { defineTool, ok, versionOf } from "./tool.ts";

const MAX_LINES = 400;
const MAX_LINE_CHARS = 2_000;

export const readFile = defineTool({
  name: "read_file",
  description:
    "Lit une plage de lignes d'un fichier. Donne aussi la version du fichier, exigée par edit_file.",
  schema: z.strictObject({
    path: z.string().describe("Chemin relatif à la racine du dépôt"),
    startLine: z.number().int().min(1).default(1),
    lineCount: z.number().int().min(1).max(MAX_LINES).default(200),
  }),
  plan({ path: requested, startLine, lineCount }, { candidate }) {
    const path = normalizeRepoPath(requested);
    const { text, hash } = candidate.read(path);
    return {
      effect: { kind: "read", target: path },
      run: () => {
        const lines = text.split("\n");
        if (lines.at(-1) === "") lines.pop();
        const total = lines.length;
        if (startLine > Math.max(total, 1)) {
          throw new AgentError("out_of_range", `${path} ne compte que ${total} lignes`);
        }
        const selected = lines.slice(startLine - 1, startLine - 1 + lineCount);
        const end = startLine - 1 + selected.length;
        const cut = selected.some((line) => line.length > MAX_LINE_CHARS);
        const body = selected.map(
          (line, i) =>
            `${startLine + i}| ${line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}[…]` : line}`,
        );
        const header = `${path} · version ${versionOf(hash)} · lignes ${total === 0 ? 0 : startLine}-${end} sur ${total}`;
        const next = end < total ? [`[suite : startLine=${end + 1}]`] : [];
        return ok([header, ...body, ...next].join("\n"), { path, hash }, end < total || cut);
      },
    };
  },
});
