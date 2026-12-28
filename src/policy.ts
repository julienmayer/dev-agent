import type { Permission, TaskContract } from "./state.ts";
import { canonicalJson, escapeControl, sha256 } from "./util.ts";
import { isUnder } from "./workspace/paths.ts";

/**
 * Effet réel d'une action, calculé par le moteur à partir des cibles résolues.
 * La politique juge cet effet, jamais l'intention annoncée par le modèle.
 */
export type Effect =
  | { kind: "read"; target: string }
  | {
      kind: "edit";
      path: string;
      beforeHash: string | null;
      /** `null` : le fichier est supprimé. */
      afterHash: string | null;
      revision: number;
      addsSecret: boolean;
      preview: string;
    }
  | {
      kind: "check";
      profile: string;
      image: string;
      argv: readonly string[];
      targets: readonly string[];
      revision: number;
    }
  | { kind: "command"; command: string; image: string; timeoutMs: number; revision: number }
  | { kind: "web"; url: string }
  | { kind: "mcp"; server: string; tool: string; arguments: Record<string, unknown> }
  | { kind: "egress"; endpoint: string; model: string }
  | {
      kind: "apply";
      root: string;
      files: readonly { path: string; beforeHash: string | null; afterHash: string | null }[];
      verified: boolean;
      preview: string;
    };

export interface Decision {
  decision: "allow" | "ask" | "deny";
  reason: string;
}

const allow = (reason: string): Decision => ({ decision: "allow", reason });
const ask = (reason: string): Decision => ({ decision: "ask", reason });
const deny = (reason: string): Decision => ({ decision: "deny", reason });

/** Effets accordés d'avance par un droit du mandat. Sans lui, la raison de demander. */
const GRANTABLE = {
  check: { permission: "check", missing: "exécuter du code du dépôt n'est pas couvert par le mandat" },
  command: { permission: "command", missing: "exécuter une commande n'est pas couvert par le mandat" },
  web: { permission: "web", missing: "cette adresse serait envoyée hors de la machine" },
  mcp: { permission: "mcp", missing: "cet outil agit hors du conteneur, avec les droits de son serveur" },
  egress: { permission: "remote", missing: "des extraits du dépôt quitteraient cette machine" },
} as const satisfies Partial<Record<Effect["kind"], { permission: Permission; missing: string }>>;

/** Politique déterministe, extérieure au modèle. */
export function decide(contract: TaskContract, effect: Effect): Decision {
  switch (effect.kind) {
    case "read":
      return allow("lecture bornée du candidat");
    case "edit":
      return decideEdit(contract, effect);
    case "apply":
      return ask("écrire sur le dépôt original exige toujours un accord distinct");
    default: {
      const { permission, missing } = GRANTABLE[effect.kind];
      return contract.granted.includes(permission)
        ? allow(`couvert par le droit ${permission}`)
        : ask(missing);
    }
  }
}

function decideEdit(contract: TaskContract, effect: Extract<Effect, { kind: "edit" }>): Decision {
  if (contract.kind === "question") return deny("la tâche est en lecture seule");
  if (effect.addsSecret) return deny("le contenu proposé ressemble à un secret");
  const guarded = contract.protectedPaths.find((prefix) => isUnder(effect.path, prefix));
  if (guarded) return deny(`chemin protégé par le contrat : ${guarded}`);
  if (contract.scope.length > 0 && !contract.scope.some((prefix) => isUnder(effect.path, prefix))) {
    return ask("fichier hors du périmètre déclaré");
  }
  return contract.granted.includes("edit")
    ? allow("édition de la copie couverte par le mandat")
    : ask("modifier la copie n'est pas couvert par le mandat");
}

/** Lie un accord à la session et aux paramètres exacts : toute différence matérielle change l'empreinte. */
export function effectFingerprint(sessionId: string, effect: Effect): string {
  return sha256(canonicalJson({ sessionId, effect }));
}

/** Action exacte et portée, telles qu'elles sont montrées à la personne qui décide. */
export function describeEffect(effect: Effect): string {
  return escapeControl(effectText(effect));
}

function effectText(effect: Effect): string {
  switch (effect.kind) {
    case "read":
      return `Lire ${effect.target}`;
    case "edit":
      return `Modifier dans la copie ${effect.path} (révision ${effect.revision})\n${effect.preview}`;
    case "check":
      return `Exécuter le contrôle ${effect.profile} sur la révision ${effect.revision}, dans un conteneur sans réseau\n  commande : ${[...effect.argv, ...effect.targets].join(" ")}\n  image : ${effect.image}`;
    case "command":
      return `Exécuter une commande sur la révision ${effect.revision}, dans un conteneur sans réseau\n  commande : ${effect.command}\n  image : ${effect.image}`;
    case "web":
      return `Consulter sur le web ${effect.url}`;
    case "mcp":
      return `Appeler l'outil ${effect.tool} du serveur MCP ${effect.server}\n  arguments : ${JSON.stringify(effect.arguments)}`;
    case "egress":
      return `Envoyer la demande et des extraits du dépôt au modèle distant ${effect.model}\n  destination : ${effect.endpoint}`;
    case "apply":
      return `Écrire ${effect.files.length} fichier(s) dans le dépôt original ${effect.root}\n${effect.verified ? "" : "ATTENTION : les critères de fin ne sont pas vérifiés sur cette version\n"}${effect.preview}`;
  }
}
