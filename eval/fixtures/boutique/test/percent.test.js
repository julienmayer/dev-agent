import assert from "node:assert/strict";
import { test } from "node:test";
import { isValidPercent } from "../src/index.js";

test("accepte une valeur ordinaire", () => {
  assert.equal(isValidPercent(50), true);
});

test("accepte zéro", () => {
  assert.equal(isValidPercent(0), true);
});

test("refuse une valeur supérieure à 100", () => {
  assert.equal(isValidPercent(101), false);
});
