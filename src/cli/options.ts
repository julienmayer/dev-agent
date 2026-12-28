import { parseArgs, type ParseArgsConfig } from "node:util";
import { AgentError } from "../errors.ts";
import type { Limits, Permission } from "../state.ts";

const OPTIONS = {
  help: { type: "boolean", short: "h" },
  version: { type: "boolean" },
  json: { type: "boolean" },
  quiet: { type: "boolean", short: "q" },
  repo: { type: "string" },
  config: { type: "string" },
  model: { type: "string", short: "m" },
  allow: { type: "string", multiple: true },
  check: { type: "string", multiple: true },
  scope: { type: "string", multiple: true },
  protect: { type: "string", multiple: true },
  include: { type: "string", multiple: true },
  constraint: { type: "string", multiple: true },
  "preserve-api": { type: "boolean" },
  "no-map": { type: "boolean" },
  "max-turns": { type: "string" },
  "max-tool-calls": { type: "string" },
  "max-attempts": { type: "string" },
  "max-duration": { type: "string" },
  "max-cost": { type: "string" },
  "context-tokens": { type: "string" },
  "output-tokens": { type: "string" },
  "source-file": { type: "string" },
  global: { type: "boolean" },
  "older-than": { type: "string" },
} as const satisfies ParseArgsConfig["options"];

export type Values = ReturnType<
  typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>
>["values"];

export function parseCommandLine(argv: readonly string[]): {
  command: string | undefined;
  args: string[];
  values: Values;
} {
  try {
    const { values, positionals } = parseArgs({ args: [...argv], options: OPTIONS, allowPositionals: true });
    const [command, ...args] = positionals;
    return { command, args, values };
  } catch (error) {
    throw new AgentError("usage", (error as Error).message);
  }
}

export function numberOption(values: Values, name: keyof Values): number | undefined {
  const raw = values[name];
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (raw === "" || !Number.isFinite(value) || value < 0) {
    throw new AgentError("usage", `--${name} attend un nombre positif`);
  }
  return value;
}

export function limitOverrides(values: Values): Partial<Limits> {
  const seconds = numberOption(values, "max-duration");
  const entries: [keyof Limits, number | undefined][] = [
    ["maxTurns", numberOption(values, "max-turns")],
    ["maxToolCalls", numberOption(values, "max-tool-calls")],
    ["maxAttempts", numberOption(values, "max-attempts")],
    ["maxDurationMs", seconds === undefined ? undefined : seconds * 1000],
    ["maxCostUsd", numberOption(values, "max-cost")],
    ["contextTokens", numberOption(values, "context-tokens")],
    ["outputTokens", numberOption(values, "output-tokens")],
  ];
  return Object.fromEntries(entries.filter(([, value]) => value !== undefined));
}

const PERMISSIONS: readonly Permission[] = ["edit", "check", "command", "web", "mcp", "remote"];

/** Accepte `--allow edit,check` comme `--allow edit --allow check`. */
export function permissions(values: Values): Permission[] {
  const names = (values.allow ?? []).flatMap((item) => item.split(",")).map((item) => item.trim());
  return names.map((name) => {
    const permission = PERMISSIONS.find((known) => known === name);
    if (!permission) {
      throw new AgentError("usage", `--allow ${name} : valeurs admises ${PERMISSIONS.join(", ")}`);
    }
    return permission;
  });
}

export const HELP = `DevAgent : agent de développement local. Il lit, écrit, exécute et vérifie du code.

Usage : devagent <commande> [arguments] [options]

Conversation
  chat [session]          Discuter, créer, corriger et lancer des commandes, message après message

Tâches
  run "<objectif>"        Proposer un correctif vérifié. L'original n'est pas modifié
  ask "<question>"        Expliquer, localiser, relire un diff ou reproduire une panne, en lecture seule
  resume <session>        Reprendre une session interrompue, suspendue ou à court de budget
  apply <session>         Appliquer le diff au dépôt original, après un accord distinct
  cancel <session>        Annuler une session suspendue

Décisions et suivi
  approve | deny <session>   Répondre à la demande d'accord en attente
  sessions                   Lister les sessions
  show <session>             Résumé, diff, preuves et limites
  export <session>           Trace JSON expurgée, sans contenu de fichier

Mémoire et maintenance
  memory add "<fait>" | list | search "<mots>" | edit <id> "<fait>" | remove <id>
  purge <session> | purge --older-than <jours>
  doctor                     Vérifier l'environnement
  demo                       Démonstration déterministe, sans compte ni clé

Options des tâches
  --repo <chemin>            Dépôt cible (défaut : répertoire courant)
  -m, --model <id>           ollama:NOM, local:NOM ou openai:NOM (ou DEVAGENT_MODEL)
  --allow <droits>           Mandat : edit, check, command, web, mcp, remote (séparés par des virgules)
  --check <profil>           Contrôle exigé en fin de tâche (défaut : test, aucun pour chat)
  --scope <chemin>           Limiter les modifications sans accord supplémentaire
  --protect <chemin>         Interdire toute modification
  --include <chemin>         Admettre un fichier non suivi par Git
  --constraint "<règle>"     Ajouter une contrainte à la tâche
  --preserve-api             Refuser tout changement de l'API publique
  --no-map                   Ne pas fournir de carte du dépôt

Limites
  --max-turns, --max-tool-calls, --max-attempts, --max-duration <s>, --max-cost <$>
  --context-tokens, --output-tokens

Général
  --json                     Résultat structuré sur la sortie standard
  -q, --quiet                Ne pas afficher la progression
  --config <fichier>         Configuration (défaut : $DEVAGENT_HOME/config.json)

Codes de sortie : 0 réussite · 1 échec · 2 usage · 3 accord attendu · 4 budget épuisé
                  5 à reprendre · 130 annulé`;
