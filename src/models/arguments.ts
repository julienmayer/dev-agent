/**
 * Arguments reçus d'un fournisseur sous forme de texte JSON. Un texte invalide est
 * conservé tel quel : la validation de l'outil le refusera avec un diagnostic utile.
 */
export function parseArguments(text: string): unknown {
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

/** Forme attendue par les fournisseurs qui exigent un objet. */
export function argumentsObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : { valeur_invalide: value };
}
