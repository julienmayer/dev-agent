import assert from "node:assert/strict";
import { test } from "node:test";
import { applyDiscount, orderTotal, shippingCost } from "../src/index.js";

test("applique une remise de 10 %", () => {
  assert.equal(applyDiscount(2000, 10), 1800);
});

test("facture la livraison d'une petite commande", () => {
  assert.equal(shippingCost(1000), 490);
});

test("additionne les lignes et le port", () => {
  assert.equal(orderTotal([{ unitCents: 1000, quantity: 2 }]), 2490);
});
