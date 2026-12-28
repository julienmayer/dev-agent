import { expect, test } from "vitest";
import { apiSurface } from "../src/symbols.ts";

test("la surface d'API voit noms, paramètres et réexportations", () => {
  const before =
    'export function f(a, b) {\n}\nexport const g = (x) => x;\nexport { h, i as j } from "./h.js";\n';
  expect(apiSurface(before)).toEqual([
    "const g(x)",
    "function f(a, b)",
    '{ h } from "./h.js"',
    '{ i as j } from "./h.js"',
  ]);
  expect(apiSurface(before.replace("return", ""))).toEqual(apiSurface(before));
  expect(apiSurface(before.replace("(a, b)", "(a)"))).not.toEqual(apiSurface(before));
});
