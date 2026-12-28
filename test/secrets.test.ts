import { expect, test } from "vitest";
import { isSecretPath, redact, redactJson, REDACTED } from "../src/secrets.ts";

test.each([
  ".env",
  ".env.local",
  "config/.npmrc",
  "certs/server.pem",
  ".aws/config",
  "secrets.json",
  "id_ed25519",
])("exclut %s", (path) => expect(isSecretPath(path)).toBe(true));

test.each([".env.example", "src/secrets.ts", "src/keyboard.js", "docs/credentials.md", "src/token.ts"])(
  "conserve %s",
  (path) => expect(isSecretPath(path)).toBe(false),
);

test.each([
  ["clé AWS", "id = AKIA" + "ABCDEFGHIJKLMNOP"],
  ["jeton GitHub", "ghp_" + "a".repeat(36)],
  ["mot de passe d'URL", "postgres://app:motdepasse@db/x"],
  ["affectation littérale", 'const apiKey = "valeur-factice-123456"'],
  ["clé privée", "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----"],
])("expurge : %s", (_name, text) => expect(redact(text)).toContain(REDACTED));

test("laisse intact le code ordinaire", () => {
  const code = 'const token = readToken(); if (password === "") throw new Error("mot de passe requis");';
  expect(redact(code)).toBe(code);
});

test("expurge les textes à toute profondeur et conserve les autres valeurs", () => {
  const key = "ghp_" + "a".repeat(36);
  const value = { arguments: [key, 3, null], nested: { key, ok: true }, empty: null };
  expect(redactJson(value)).toEqual({
    arguments: [REDACTED, 3, null],
    nested: { key: REDACTED, ok: true },
    empty: null,
  });
});
