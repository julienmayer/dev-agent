import assert from "node:assert/strict";
import { test } from "node:test";
import { paginate, reserveItems } from "../src/index.js";

test("rend la première page", () => {
  assert.deepEqual(paginate(["a", "b", "c", "d"], 1, 2).items, ["a", "b"]);
});

test("retire les unités réservées", () => {
  assert.equal(reserveItems({ cafe: 3 }, "cafe", 2).cafe, 1);
});

test("refuse une réservation impossible", () => {
  assert.throws(() => reserveItems({ cafe: 1 }, "cafe", 2), RangeError);
});
