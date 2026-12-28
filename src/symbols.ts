/** Extraction lexicale des symboles. Heuristique assumée : voir docs/architecture.md. */

const DECLARATIONS: readonly [RegExp, RegExp][] = [
  [
    /\.[cm]?[jt]sx?$/,
    /^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|interface|type|enum|const|let)\s+([A-Za-z_$][\w$]*)/,
  ],
  [/\.py$/, /^\s*(?:async\s+)?(?:def|class)\s+([A-Za-z_]\w*)/],
  [/\.go$/, /^(?:func(?:\s+\([^)]*\))?|type)\s+([A-Za-z_]\w*)/],
  [/\.rs$/, /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_]\w*)/],
  [
    /\.(?:java|kt|cs)$/,
    /^\s*(?:public|protected|internal)\s+.*?\b(?:class|interface|enum|record|fun)?\s*([A-Za-z_]\w*)\s*(?:\(|\{|<)/,
  ],
];

/** Noms déclarés au premier niveau d'un fichier. */
export function declaredSymbols(path: string, text: string): string[] {
  const pattern = DECLARATIONS.find(([files]) => files.test(path))?.[1];
  if (!pattern) return [];
  const names = text.split("\n").flatMap((line) => (/^\s/.test(line) ? [] : (pattern.exec(line)?.[1] ?? [])));
  return [...new Set(names)];
}

const EXPORTED =
  /^export\s+(?:default\s+)?(?:async\s+)?(?:(function\*?|class|interface|enum)\s+([\w$]+)\s*(\([^{]*\))?|(const|let|type)\s+([\w$]+)\s*(?:=\s*(?:async\s*)?(\([^)]*\))\s*=>)?|(\*\s*(?:as\s+[\w$]+\s*)?from\s*["'][^"']+["'])|\{([^}]*)\}(\s*from\s*["'][^"']+["'])?)/gm;

/** Surface publique d'un module JavaScript ou TypeScript : noms exportés et paramètres. */
export function apiSurface(text: string): string[] {
  const compact = (value = "") => value.replace(/\s+/g, " ").trim();
  return [...text.matchAll(EXPORTED)]
    .flatMap(([, kind, name, params, binding, bound, arrow, star, list, from]) => {
      if (name) return [`${kind} ${name}${compact(params)}`];
      if (bound) return [`${binding} ${bound}${compact(arrow)}`];
      if (star) return [compact(star)];
      return (list ?? "")
        .split(",")
        .map(compact)
        .filter(Boolean)
        .map((item) => `{ ${item} }${compact(from) && ` ${compact(from)}`}`);
    })
    .sort();
}

/** Mots utiles d'un texte : identifiants découpés, accents retirés. */
export function words(text: string): Set<string> {
  const parts = text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  return new Set(parts.filter((word) => word.length > 2 && !STOP_WORDS.has(word)));
}

const STOP_WORDS = new Set(
  "les des une est sont dans pour par sur avec sans que qui quoi quel quelle cette ces son ses leur aux pas plus mais donc the and for with this that from fonction fichier corriger corrige modifier ajouter".split(
    " ",
  ),
);
