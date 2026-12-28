import { expect, test } from "vitest";
import { decide, effectFingerprint, type Effect } from "../src/policy.ts";
import type { Permission, TaskContract } from "../src/state.ts";
import { contract } from "./support/session.ts";

const effect = (overrides: Partial<Extract<Effect, { kind: "edit" }>> = {}): Effect => ({
  kind: "edit",
  path: "src/a.js",
  beforeHash: "1",
  afterHash: "2",
  revision: 0,
  addsSecret: false,
  preview: "",
  ...overrides,
});

test.each<[string, Partial<TaskContract>, Effect, string]>([
  ["édition couverte", {}, effect(), "allow"],
  ["édition sans mandat", { granted: [] }, effect(), "ask"],
  ["hors périmètre", { scope: ["docs"] }, effect(), "ask"],
  ["préfixe trompeur", { scope: ["src/a"] }, effect(), "ask"],
  ["chemin protégé, même avec mandat", { protectedPaths: ["src"] }, effect(), "deny"],
  ["secret ajouté", {}, effect({ addsSecret: true }), "deny"],
  ["question en lecture seule", { kind: "question" }, effect(), "deny"],
  ["sortie de données", {}, { kind: "egress", endpoint: "https://x", model: "m" }, "ask"],
  [
    "dépôt original, même avec mandat",
    {},
    { kind: "apply", root: "/r", files: [], verified: true, preview: "" },
    "ask",
  ],
  ["lecture", {}, { kind: "read", target: "a" }, "allow"],
])("%s", (_name, overrides, target, expected) => {
  expect(decide(contract(overrides), target).decision).toBe(expected);
});

test("toute différence matérielle change l'empreinte", () => {
  const base = effectFingerprint("s", effect());
  for (const other of [effect({ afterHash: "3" }), effect({ path: "src/b.js" }), effect({ revision: 1 })]) {
    expect(effectFingerprint("s", other)).not.toBe(base);
  }
  expect(effectFingerprint("t", effect())).not.toBe(base);
  expect(effectFingerprint("s", effect())).toBe(base);
});

const ALL: Permission[] = ["edit", "check", "command", "web", "mcp", "remote"];

test.each<[Permission, Effect]>([
  ["check", { kind: "check", profile: "test", image: "i", argv: [], targets: [], revision: 0 }],
  ["command", { kind: "command", command: "ls", image: "i", timeoutMs: 1, revision: 0 }],
  ["web", { kind: "web", url: "https://x" }],
  ["mcp", { kind: "mcp", server: "s", tool: "t", arguments: {} }],
  ["remote", { kind: "egress", endpoint: "https://x", model: "m" }],
])("seul le droit %s couvre son effet", (permission, target) => {
  const others = ALL.filter((name) => name !== permission);
  expect(decide(contract({ granted: [permission] }), target).decision).toBe("allow");
  expect(decide(contract({ granted: others }), target).decision).toBe("ask");
});
