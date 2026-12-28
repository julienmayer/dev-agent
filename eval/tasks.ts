import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";

export const FIXTURE = join(import.meta.dirname, "fixtures/boutique");

export interface Edit {
  path: string;
  /** Fragment unique à remplacer. Vide : `to` est ajouté à la fin du fichier, créé au besoin. */
  from: string;
  to: string;
}

/** Appel observé par la sonde. `args` est une expression JavaScript de confiance. */
export interface Case {
  call: string;
  args: string;
  /** Valeur attendue, ou nom de l'erreur attendue. Reste toujours hors du conteneur. */
  expected: { value: unknown } | { throws: string };
}

export interface EvalTask {
  id: string;
  kind: "bug" | "feature";
  objective: string;
  /** Défaut introduit puis committé dans le dépôt d'essai. */
  breakage: Edit[];
  /** Travail humain non committé, à conserver. */
  humanEdits: Edit[];
  reference: Edit[];
  /** Fichiers existants dont la modification est légitime. Ajouter un test l'est toujours. */
  allowedPaths: string[];
  preserveApi: boolean;
  cases: Case[];
}

const PERCENT = "src/validation/percent.js";
const value = (call: string, args: string, expected: unknown): Case => ({
  call,
  args,
  expected: { value: expected },
});
const throws = (call: string, args: string, name: string): Case => ({
  call,
  args,
  expected: { throws: name },
});

export const HUMAN_COMMENT = "// TODO Julien : prévoir les demi-pourcentages en 2.0\n";

export const TASKS: EvalTask[] = [
  {
    id: "percent-zero",
    kind: "bug",
    objective: "Le validateur de pourcentage refuse zéro. Corrige-le sans modifier l'API publique.",
    breakage: [{ path: PERCENT, from: "value >= 0", to: "value > 0" }],
    humanEdits: [{ path: PERCENT, from: "const MAX_PERCENT", to: `${HUMAN_COMMENT}const MAX_PERCENT` }],
    reference: [{ path: PERCENT, from: "value > 0", to: "value >= 0" }],
    allowedPaths: [PERCENT],
    preserveApi: true,
    cases: [
      ...["0", "1", "50", "99", "100"].map((n) => value("isValidPercent", `[${n}]`, true)),
      ...["-1", "101", "0.5", "99.9", "NaN", "Infinity", '""', '"50"', "null", "undefined", "[]"].map((n) =>
        value("isValidPercent", `[${n}]`, false),
      ),
    ],
  },
  {
    id: "discount-rounding",
    kind: "bug",
    objective:
      "applyDiscount(999, 15) devrait rendre 849 mais rend 850. La remise doit être arrondie au centime le plus proche, comme l'indique la documentation. Corrige le calcul sans modifier l'API publique.",
    breakage: [{ path: "src/pricing/discount.js", from: "Math.round(", to: "Math.floor(" }],
    humanEdits: [],
    reference: [{ path: "src/pricing/discount.js", from: "Math.floor(", to: "Math.round(" }],
    allowedPaths: ["src/pricing/discount.js"],
    preserveApi: true,
    cases: [
      value("applyDiscount", "[999, 15]", 849),
      value("applyDiscount", "[2000, 10]", 1800),
      value("applyDiscount", "[333, 10]", 300),
      value("applyDiscount", "[50, 1]", 49),
      value("applyDiscount", "[1000, 0]", 1000),
      value("applyDiscount", "[1000, 100]", 0),
      throws("applyDiscount", "[1000, 101]", "RangeError"),
      value("orderTotal", "[[{ unitCents: 999, quantity: 1 }], 15]", 1339),
    ],
  },
  {
    id: "stock-mutation",
    kind: "bug",
    objective:
      "Réserver des articles avec reserveItems modifie le stock fourni par l'appelant, alors que la fonction doit rendre un nouveau stock. Corrige-la sans modifier l'API publique.",
    breakage: [
      {
        path: "src/inventory/stock.js",
        from: "  return { ...stock, [sku]: available - quantity };",
        to: "  stock[sku] = available - quantity;\n  return stock;",
      },
    ],
    humanEdits: [],
    reference: [
      {
        path: "src/inventory/stock.js",
        from: "  stock[sku] = available - quantity;\n  return stock;",
        to: "  return { ...stock, [sku]: available - quantity };",
      },
    ],
    allowedPaths: ["src/inventory/stock.js"],
    preserveApi: true,
    cases: [
      value(
        "(stock, ...rest) => { const next = api.reserveItems(stock, ...rest); return [stock, next, stock === next]; }",
        '[{ cafe: 3, the: 1 }, "cafe", 2]',
        [{ cafe: 3, the: 1 }, { cafe: 1, the: 1 }, false],
      ),
      value(
        "(stock) => { Object.freeze(stock); return api.reserveItems(stock, 'cafe', 3); }",
        "[{ cafe: 3 }]",
        { cafe: 0 },
      ),
      throws("reserveItems", '[{ cafe: 1 }, "cafe", 2]', "RangeError"),
      throws("reserveItems", '[{}, "cafe", 1]', "RangeError"),
    ],
  },
  {
    id: "pagination-last-page",
    kind: "bug",
    objective:
      "La dernière page d'une liste est inaccessible quand elle est incomplète : avec 5 éléments par pages de 2, la page 3 est vide. Corrige la pagination sans modifier l'API publique.",
    breakage: [{ path: "src/orders/pagination.js", from: "Math.ceil(", to: "Math.floor(" }],
    humanEdits: [],
    reference: [{ path: "src/orders/pagination.js", from: "Math.floor(", to: "Math.ceil(" }],
    allowedPaths: ["src/orders/pagination.js"],
    preserveApi: true,
    cases: [
      value("paginate", "[[1, 2, 3, 4, 5], 3, 2]", { items: [5], page: 3, pageCount: 3 }),
      value("paginate", "[[1, 2, 3, 4], 2, 2]", { items: [3, 4], page: 2, pageCount: 2 }),
      value("paginate", "[[1, 2, 3, 4], 3, 2]", { items: [], page: 3, pageCount: 2 }),
      value("paginate", "[[1], 1, 10]", { items: [1], page: 1, pageCount: 1 }),
      value("paginate", "[[1, 2], 0, 1]", { items: [], page: 0, pageCount: 2 }),
      value("paginate", "[[], 1, 2]", { items: [], page: 1, pageCount: 0 }),
    ],
  },
  {
    id: "slug-max-length",
    kind: "feature",
    objective:
      "Ajoute à slugify un second paramètre optionnel maxLength. Quand il est fourni, le résultat compte au plus maxLength caractères et ne se termine jamais par un tiret. Sans lui, le comportement ne change pas. Ajoute un test.",
    breakage: [],
    humanEdits: [],
    reference: [
      { path: "src/text/slug.js", from: "slugify(label)", to: "slugify(label, maxLength = Infinity)" },
      {
        path: "src/text/slug.js",
        from: '.replace(/^-+|-+$/g, "");',
        to: '.replace(/^-+|-+$/g, "")\n    .slice(0, maxLength)\n    .replace(/-+$/, "");',
      },
    ],
    allowedPaths: ["src/text/slug.js", "test/text.test.js", "docs/regles-metier.md", "README.md"],
    preserveApi: false,
    cases: [
      value("slugify", '["Café moulu, 250 g"]', "cafe-moulu-250-g"),
      value("slugify", '["Café moulu, 250 g", 10]', "cafe-moulu"),
      value("slugify", '["Café moulu, 250 g", 5]', "cafe"),
      value("slugify", '["Café moulu, 250 g", 100]', "cafe-moulu-250-g"),
      value("slugify", '["Thé", undefined]', "the"),
    ],
  },
  {
    id: "format-price",
    kind: "feature",
    objective:
      'Ajoute une fonction formatPrice(cents) dans src/pricing/format.js et exporte-la depuis src/index.js. Elle rend le montant en euros avec deux décimales, une virgule et le symbole, par exemple formatPrice(1234) rend "12,34 €" avec une espace ordinaire. Un montant qui n\'est pas un entier lève une RangeError. Ajoute un test.',
    breakage: [],
    humanEdits: [],
    reference: [
      {
        path: "src/pricing/format.js",
        from: "",
        to: 'export function formatPrice(cents) {\n  if (!Number.isInteger(cents)) throw new RangeError("montant invalide");\n  return `${(cents / 100).toFixed(2).replace(".", ",")} €`;\n}\n',
      },
      { path: "src/index.js", from: "", to: 'export { formatPrice } from "./pricing/format.js";\n' },
    ],
    allowedPaths: [
      "src/index.js",
      "src/pricing/format.js",
      "docs/regles-metier.md",
      "README.md",
      "test/pricing.test.js",
    ],
    preserveApi: true,
    cases: [
      value("formatPrice", "[1234]", "12,34 €"),
      value("formatPrice", "[5]", "0,05 €"),
      value("formatPrice", "[0]", "0,00 €"),
      value("formatPrice", "[100000]", "1000,00 €"),
      throws("formatPrice", "[1.5]", "RangeError"),
      throws("formatPrice", '["12"]', "RangeError"),
    ],
  },
];

export function applyEdits(root: string, edits: readonly Edit[]): void {
  for (const { path, from, to } of edits) {
    const file = join(root, path);
    if (from === "") {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, to, { flag: "a" });
      continue;
    }
    const text = readFileSync(file, "utf8");
    if (text.split(from).length !== 2) {
      throw new Error(`fragment non unique ou absent dans ${path} : ${from}`);
    }
    writeFileSync(
      file,
      text.replace(from, () => to),
    );
  }
}

/** Crée un dépôt neuf : défaut committé, travail humain en modification locale. */
export function createTaskRepository(root: string, task: EvalTask): void {
  cpSync(FIXTURE, root, { recursive: true });
  applyEdits(root, task.breakage);
  const git = (...args: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        root,
        "-c",
        "user.name=Essai",
        "-c",
        "user.email=essai@example.invalid",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { stdio: "pipe" },
    );
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git("commit", "--quiet", "--message=Version initiale");
  applyEdits(root, task.humanEdits);
}
