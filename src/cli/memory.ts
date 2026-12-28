import { resolve } from "node:path";
import { AgentError } from "../errors.ts";
import { Knowledge, type Fact } from "../knowledge.ts";
import { escapeControl, sha256 } from "../util.ts";
import { canonicalRoot, normalizeRepoPath, readRepoFile } from "../workspace/paths.ts";
import { print, required, withStore, type Command, type Invocation } from "./command.ts";

const MAX_SOURCE_BYTES = 8 * 1024 * 1024;
const MAX_RESULTS = 20;

type Action = (knowledge: Knowledge, invocation: Invocation) => string;

const add: Action = (knowledge, { args, values }) => {
  const root = rootOf(values);
  const sourcePath = values["source-file"] === undefined ? null : normalizeRepoPath(values["source-file"]);
  const fact = knowledge.add({
    scope: values.global ? "*" : root,
    content: required(args, 1, "fait à retenir"),
    source: sourcePath ?? "utilisateur",
    sourcePath,
    sourceHash: sourcePath && hashOf(root, sourcePath),
  });
  return describe(fact);
};

const list: Action = (knowledge, { values }) => {
  const scope = values.repo ? rootOf(values) : undefined;
  return knowledge.list(scope).map(describe).join("\n") || "aucune note";
};

const search: Action = (knowledge, { args, values }) => {
  const facts = knowledge.search(required(args, 1, "mots cherchés"), rootOf(values), MAX_RESULTS);
  return facts.map(describe).join("\n") || "zéro résultat";
};

const edit: Action = (knowledge, { args, values }) => {
  const { id, sourcePath } = knowledge.get(factId(args));
  const content = required(args, 2, "fait corrigé");
  return describe(knowledge.correct(id, content, sourcePath && hashOf(rootOf(values), sourcePath)));
};

const remove: Action = (knowledge, { args }) => {
  knowledge.remove(factId(args));
  return "note effacée";
};

const ACTIONS: Record<string, Action> = { add, list, search, edit, remove };

export const memory: Command = (invocation) =>
  withStore((store) => {
    const name = invocation.args[0] ?? "";
    const action = Object.hasOwn(ACTIONS, name) ? ACTIONS[name] : undefined;
    if (!action) throw new AgentError("usage", `memory ${Object.keys(ACTIONS).join(" | ")}`);
    print(action(new Knowledge(store), invocation));
    return 0;
  });

const rootOf = ({ repo }: Invocation["values"]): string => canonicalRoot(resolve(repo ?? "."));

const hashOf = (root: string, path: string): string =>
  sha256(readRepoFile(root, path, MAX_SOURCE_BYTES).content);

function factId(args: readonly string[]): number {
  const id = Number(required(args, 1, "identifiant de la note"));
  if (!Number.isInteger(id)) throw new AgentError("usage", "l'identifiant d'une note est un entier");
  return id;
}

function describe({ id, content, scope, source, validatedAt, revision }: Fact): string {
  const date = new Date(validatedAt).toISOString().slice(0, 10);
  return escapeControl(
    `${id}. ${content}\n   portée ${scope} · source ${source} · validée ${date} · révision ${revision}`,
  );
}
