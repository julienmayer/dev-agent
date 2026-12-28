import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { AgentError, errorMessage } from "../errors.ts";
import { decodeText } from "../util.ts";
import { canonicalRoot, normalizeRepoPath, readRepoFile } from "../workspace/paths.ts";

const MANIFEST = "SKILL.md";
const MAX_FILE_BYTES = 256 * 1024;
const MAX_DESCRIPTION_CHARS = 500;

/** Méthode de travail écrite par la personne : un dossier contenant SKILL.md et, au besoin, d'autres fichiers. */
export interface Skill {
  name: string;
  description: string;
  directory: string;
}

/** Compétences des dossiers de la personne. Un même nom garde la première trouvée. */
export function findSkills(directories: readonly string[], onProblem: (problem: string) => void): Skill[] {
  const skills = new Map<string, Skill>();
  for (const directory of directories.flatMap(subdirectories)) {
    try {
      const skill = readManifest(directory);
      if (!skills.has(skill.name)) skills.set(skill.name, skill);
    } catch (error) {
      onProblem(`compétence ignorée, ${directory} : ${errorMessage(error)}`);
    }
  }
  return [...skills.values()];
}

function subdirectories(root: string): string[] {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .sort()
    .map((name) => join(root, name))
    .filter((path) => existsSync(join(path, MANIFEST)));
}

function readManifest(path: string): Skill {
  const directory = canonicalRoot(path);
  const { fields } = splitManifest(readSkillFile(directory, MANIFEST));
  const { name = basename(path), description } = fields;
  if (!/^[\w-]{1,64}$/.test(name)) throw new AgentError("invalid_skill", `nom invalide : ${name}`);
  if (!description) throw new AgentError("invalid_skill", `description absente de ${MANIFEST}`);
  return { name, description: description.slice(0, MAX_DESCRIPTION_CHARS), directory };
}

/** Consignes de la compétence, sans son en-tête. */
export const skillBody = ({ directory }: Skill): string =>
  splitManifest(readSkillFile(directory, MANIFEST)).body;

/** Lit un fichier de la compétence, sans pouvoir sortir de son dossier. */
export function readSkillFile(directory: string, file: string): string {
  const text = decodeText(readRepoFile(directory, normalizeRepoPath(file), MAX_FILE_BYTES).content);
  if (text === undefined) throw new AgentError("binary_file", `contenu binaire : ${file}`);
  return text;
}

export function skillFiles({ directory }: Skill): string[] {
  return readdirSync(directory, { recursive: true, encoding: "utf8" })
    .filter((path) => path !== MANIFEST && statSync(join(directory, path)).isFile())
    .sort();
}

/** En-tête réduit aux champs simples de YAML : `clé: valeur`, suite indentée comprise. */
function splitManifest(text: string): { fields: Record<string, string>; body: string } {
  const match = /^---\r?\n([^]*?)\r?\n---\r?\n?([^]*)$/.exec(text);
  if (!match) return { fields: {}, body: text };
  const fields: Record<string, string> = {};
  let current = "";
  for (const line of match[1]!.split(/\r?\n/)) {
    const field = /^([\w-]+):\s*(.*)$/.exec(line);
    if (field) {
      current = field[1]!;
      fields[current] = /^[>|][+-]?$/.test(field[2]!) ? "" : field[2]!;
    } else if (current && /^\s+\S/.test(line)) {
      fields[current] = `${fields[current]} ${line.trim()}`.trim();
    }
  }
  return { fields: Object.fromEntries(Object.entries(fields).map(unquoted)), body: match[2]!.trim() };
}

const unquoted = ([key, value]: [string, string]): [string, string] => [
  key,
  value.replace(/^(["'])(.*)\1$/, "$2"),
];
