import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { createModel, loadConfig, resolveLimits } from "../src/cli/config.ts";
import { DEFAULT_LIMITS } from "../src/state.ts";
import { temporaryDirectory } from "./support/repository.ts";

const noConfig = loadConfig("/absent/config.json");

function configFile(content: string): string {
  const path = join(temporaryDirectory(), "config.json");
  writeFileSync(path, content);
  return path;
}

describe("fichier de configuration", () => {
  test("son absence n'est une erreur que s'il a été demandé", () => {
    expect(noConfig).toMatchObject({ limits: {}, profiles: {}, pricing: {} });
    expect(() => loadConfig("/absent/config.json", true)).toThrow(/introuvable/);
  });

  test("un JSON invalide est refusé", () => {
    expect(() => loadConfig(configFile("{"))).toThrow(/illisible/);
  });

  test("une clé inconnue est refusée", () => {
    expect(() => loadConfig(configFile('{"limites": {}}'))).toThrow(/invalide/);
  });
});

describe("limites", () => {
  test("la ligne de commande l'emporte sur la configuration, qui l'emporte sur les défauts", () => {
    const config = loadConfig(configFile('{"limits": {"maxTurns": 5, "maxToolCalls": 9}}'));
    expect(resolveLimits(config, { maxTurns: 7 })).toEqual({
      ...DEFAULT_LIMITS,
      maxTurns: 7,
      maxToolCalls: 9,
    });
  });

  test.each([
    ["valeur négative", { maxTurns: -1 }, /limites invalides/],
    ["sortie trop grande", { contextTokens: 4_000, outputTokens: 2_000 }, /moitié du contexte/],
    ["réserve trop grande", { maxToolCalls: 3, reservedToolCalls: 3 }, /part réservée/],
  ])("refuse une configuration incohérente : %s", (_name, overrides, message) => {
    expect(() => resolveLimits(noConfig, overrides)).toThrow(message);
  });
});

test.each(["qwen3", "ollama:", "inconnu:modele"])("refuse l'identifiant de modèle %s", (id) => {
  expect(() => createModel(id, DEFAULT_LIMITS, noConfig)).toThrow(/modèle|fournisseur/);
});
