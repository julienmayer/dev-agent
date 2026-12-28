import assert from "node:assert/strict";
import { test } from "node:test";
import { isValidEmail, slugify } from "../src/index.js";

test("retire les accents et la ponctuation", () => {
  assert.equal(slugify("Café moulu, 250 g"), "cafe-moulu-250-g");
});

test("reconnaît une adresse simple", () => {
  assert.equal(isValidEmail("client@example.com"), true);
  assert.equal(isValidEmail("client"), false);
});
