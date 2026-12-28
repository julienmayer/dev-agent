import { execFile } from "node:child_process";
import { z } from "zod";
import { AgentError } from "../errors.ts";
import { normalizeRepoPath } from "../workspace/paths.ts";
import { defineTool, ok } from "./tool.ts";

const MAX_EXCERPT_CHARS = 240;

export interface SearchMatch {
  path: string;
  line: number;
  excerpt: string;
}

export interface SearchOptions {
  regex?: boolean;
  ignoreCase?: boolean;
  /** Fichier ou répertoire relatif. */
  under?: string;
  signal?: AbortSignal;
}

const eventSchema = z.object({
  type: z.string(),
  data: z.object({
    path: z.object({ text: z.string() }).optional(),
    line_number: z.number().nullish(),
    lines: z.object({ text: z.string() }).optional(),
  }),
});

/** Recherche avec ripgrep, littérale par défaut. Un tableau vide signifie réellement zéro résultat. */
export async function ripgrep(
  directory: string,
  query: string,
  options: SearchOptions = {},
): Promise<SearchMatch[]> {
  const args = ["--json", "--no-config", "--no-ignore", "--hidden", "--sort=path", "--max-count=200"];
  if (!options.regex) args.push("--fixed-strings");
  if (options.ignoreCase) args.push("--ignore-case");
  args.push(`--regexp=${query}`, "--", options.under ? `./${options.under}` : ".");
  const stdout = await runRipgrep(directory, args, options.signal);
  return stdout
    .split("\n")
    .filter(Boolean)
    .map((line) => eventSchema.parse(JSON.parse(line)))
    .flatMap(({ type, data }) =>
      type === "match" && data.path && data.line_number && data.lines
        ? [
            {
              path: data.path.text.replace(/^\.\//, ""),
              line: data.line_number,
              excerpt: data.lines.text.trimEnd().slice(0, MAX_EXCERPT_CHARS),
            },
          ]
        : [],
    );
}

function runRipgrep(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "rg",
      args,
      {
        cwd,
        timeout: 10_000,
        maxBuffer: 32 * 1024 * 1024,
        env: { PATH: process.env["PATH"] ?? "" },
        ...(signal && { signal }),
      },
      (error, stdout, stderr) => {
        if (!error || error.code === 1) return resolve(stdout); // code 1 : aucun résultat
        const code = String(error.code);
        if (code === "ENOENT") {
          return reject(new AgentError("tool_unavailable", "ripgrep (rg) n'est pas installé"));
        }
        if (code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
          return reject(new AgentError("too_many_results", "trop de résultats : préciser la recherche"));
        }
        reject(new AgentError("search_failed", `recherche impossible : ${stderr.trim() || error.message}`));
      },
    );
  });
}

export const search = defineTool({
  name: "search",
  description:
    "Cherche un texte exact (ou une expression régulière) dans le code. Rend chemin:ligne: extrait.",
  schema: z.strictObject({
    query: z.string().min(1).max(500),
    regex: z.boolean().default(false).describe("Vrai pour interpréter query comme une expression régulière"),
    ignoreCase: z.boolean().default(false),
    path: z.string().optional().describe("Limiter à un fichier ou un répertoire"),
    maxResults: z.number().int().min(1).max(200).default(40),
  }),
  plan({ query, regex, ignoreCase, path, maxResults }, { candidate }) {
    const under = path === undefined || path === "." || path === "" ? undefined : normalizeRepoPath(path);
    if (under && !candidate.paths.some((p) => p === under || p.startsWith(`${under}/`))) {
      throw new AgentError("not_found", `aucun fichier sous ${under}`);
    }
    return {
      effect: { kind: "read", target: under ?? "tout le candidat" },
      run: async ({ signal }) => {
        const matches = await ripgrep(candidate.searchDirectory(), query, {
          regex,
          ignoreCase,
          signal,
          ...(under && { under }),
        });
        if (matches.length === 0) return ok(`zéro résultat pour ${JSON.stringify(query)}`, { matches: 0 });
        const shown = matches.slice(0, maxResults);
        const more = matches.length - shown.length;
        const lines = shown.map((m) => `${m.path}:${m.line}: ${m.excerpt.trim()}`);
        if (more > 0) lines.push(`[${more} résultats non affichés : augmenter maxResults ou préciser path]`);
        return ok(lines.join("\n"), { matches: matches.length }, more > 0);
      },
    };
  },
});
