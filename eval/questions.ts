/** Questions de localisation annotées. `files` liste les fichiers qui contiennent la réponse. */
export interface Question {
  id: string;
  kind: "identifier" | "business";
  text: string;
  files: string[];
}

export const QUESTIONS: Question[] = [
  { id: "i1", kind: "identifier", text: "MAX_PERCENT", files: ["src/validation/percent.js"] },
  { id: "i2", kind: "identifier", text: "FREE_FROM_CENTS", files: ["src/pricing/shipping.js"] },
  { id: "i3", kind: "identifier", text: "SIMPLE_EMAIL", files: ["src/validation/email.js"] },
  { id: "i4", kind: "identifier", text: "availableUnits", files: ["src/inventory/stock.js"] },
  { id: "i5", kind: "identifier", text: "orderTotal", files: ["src/orders/order.js"] },
  { id: "i6", kind: "identifier", text: "pageCount", files: ["src/orders/pagination.js"] },
  {
    id: "b1",
    kind: "business",
    text: "À partir de quel montant les frais de port sont-ils gratuits ?",
    files: ["src/pricing/shipping.js"],
  },
  {
    id: "b2",
    kind: "business",
    text: "Que se passe-t-il quand un client commande plus d'articles que disponibles ?",
    files: ["src/inventory/stock.js"],
  },
  {
    id: "b3",
    kind: "business",
    text: "Où calcule-t-on le prix final d'un panier avec promotion ?",
    files: ["src/orders/order.js"],
  },
  {
    id: "b4",
    kind: "business",
    text: "Comment un nom de produit devient-il une adresse web ?",
    files: ["src/text/slug.js"],
  },
  {
    id: "b5",
    kind: "business",
    text: "Quelle est la règle d'arrondi d'une réduction ?",
    files: ["src/pricing/discount.js"],
  },
  {
    id: "b6",
    kind: "business",
    text: "Comment découpe-t-on un long catalogue en plusieurs écrans ?",
    files: ["src/orders/pagination.js"],
  },
];
