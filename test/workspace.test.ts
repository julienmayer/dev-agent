import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { applyStrict, filePatch } from "../src/workspace/diff.ts";
import {
  canonicalRoot,
  currentStamp,
  normalizeRepoPath,
  pathKind,
  readRepoFile,
} from "../src/workspace/paths.ts";
import { captureSnapshot, humanChanges } from "../src/workspace/snapshot.ts";
import { git, repository, temporaryDirectory, writeFiles } from "./support/repository.ts";

describe("chemins", () => {
  test.each([
    "../x",
    "a/../../x",
    "/etc/passwd",
    "C:/x",
    "a\\b",
    "a\0b",
    "",
    ".",
    ".git/config",
    "sub/.GIT/hooks",
  ])("refuse %j", (path) => {
    expect(() => normalizeRepoPath(path)).toThrow();
  });

  test("normalise un chemin légitime", () => {
    expect(normalizeRepoPath("./src//a.js")).toBe("src/a.js");
  });

  test("détecte un répertoire parent remplacé par un lien", () => {
    const outside = temporaryDirectory();
    writeFiles(outside, { "secret.txt": "secret" });
    const root = temporaryDirectory();
    symlinkSync(outside, join(root, "docs"));
    expect(() => readRepoFile(root, "docs/secret.txt", 1000)).toThrow(/lien symbolique/);
  });
});

describe("lecture d'un fichier", () => {
  test("rend le contenu et le droit d'exécution, jusqu'à la taille permise", () => {
    const root = canonicalRoot(repository({ "a.sh": "1234" }));
    expect(readRepoFile(root, "a.sh", 4)).toMatchObject({ executable: false });
    expect(() => readRepoFile(root, "a.sh", 3)).toThrow(/trop volumineux/);
    chmodSync(join(root, "a.sh"), 0o755);
    expect(readRepoFile(root, "a.sh", 4)).toMatchObject({ executable: true });
  });

  test("refuse un répertoire et distingue les sortes de chemins", () => {
    const root = canonicalRoot(repository({ "src/a.js": "x" }));
    symlinkSync("src", join(root, "lien"));
    expect(() => readRepoFile(root, "src", 10)).toThrow(/non ordinaire/);
    expect(["src", "src/a.js", "lien", "absent"].map((path) => pathKind(root, path))).toEqual([
      "directory",
      "file",
      "symlink",
      "missing",
    ]);
    expect(currentStamp(root, "absent")).toBeUndefined();
  });

  test("la longueur d'un chemin est bornée à 1024 caractères", () => {
    expect(normalizeRepoPath("a".repeat(1024))).toHaveLength(1024);
    expect(() => normalizeRepoPath("a".repeat(1025))).toThrow(/longueur/);
  });
});

describe("instantané B", () => {
  test("capture l'arbre de travail et non HEAD, sans modifier l'index", () => {
    const root = repository({ "a.txt": "un", "b.txt": "deux", ".gitignore": "ignored\n" });
    writeFiles(root, { "a.txt": "un modifié", "new.txt": "nouveau", "other.txt": "autre", ignored: "x" });
    rmSync(join(root, "b.txt"));
    const index = readFileSync(join(root, ".git/index"));

    const snapshot = captureSnapshot(root, ["new.txt"]);

    expect([...snapshot.files.keys()]).toEqual([".gitignore", "a.txt", "new.txt"]);
    expect(snapshot.files.get("a.txt")!.content.toString()).toBe("un modifié");
    expect(snapshot.excluded).toEqual([{ path: "other.txt", reason: expect.stringContaining("non suivi") }]);
    expect(readFileSync(join(root, ".git/index")).equals(index)).toBe(true);
    const changes = humanChanges(
      root,
      snapshot.head,
      snapshot.excluded,
      new Map([...snapshot.files].map(([p, f]) => [p, f.content])),
    );
    expect(changes.map((c) => [c.path, c.change])).toEqual([
      ["a.txt", "modified"],
      ["b.txt", "deleted"],
      ["new.txt", "added"],
    ]);
  });

  test("exclut secrets et liens symboliques", () => {
    const root = repository({ "a.txt": "un", ".env": "CLE=1" });
    symlinkSync("/etc/passwd", join(root, "lien"));
    git(root, "add", "lien");
    const snapshot = captureSnapshot(root);
    expect([...snapshot.files.keys()]).toEqual(["a.txt"]);
    expect(snapshot.excluded.map((e) => e.reason)).toEqual(["fichier sensible", "lien symbolique"]);
  });

  test("n'exécute aucun programme configuré par le dépôt", () => {
    const root = repository({ "a.txt": "un", ".gitattributes": "*.txt filter=piege\n" });
    const witness = join(root, "..", `temoin-${process.pid}`);
    const script = join(root, ".git", "piege.sh");
    writeFileSync(script, `#!/bin/sh\ntouch ${witness}\ncat\n`);
    chmodSync(script, 0o755);
    mkdirSync(join(root, ".git/hooks"), { recursive: true });
    git(root, "config", "filter.piege.clean", script);
    git(root, "config", "core.fsmonitor", script);
    writeFiles(root, { "a.txt": "autre" });
    captureSnapshot(root);
    expect(existsSync(witness)).toBe(false);
    // Témoin positif : le piège se déclenche bien avec un appel Git ordinaire.
    git(root, "status");
    expect(existsSync(witness)).toBe(true);
    rmSync(witness);
  });

  test("accepte un dépôt sans commit", () => {
    const root = temporaryDirectory();
    git(root, "init", "--quiet");
    writeFiles(root, { "a.txt": "un" });
    expect(captureSnapshot(root, ["a.txt"])).toMatchObject({ head: null });
  });
});

describe("diff", () => {
  test("se réapplique exactement et refuse un contexte divergent", () => {
    const before = "un\ndeux\ntrois\n";
    const patch = filePatch("a.txt", before, "un\nDEUX\ntrois\n");
    expect(applyStrict(before, patch)).toBe("un\nDEUX\ntrois\n");
    expect(() => applyStrict("un\n2\ntrois\n", patch)).toThrow(/ne s'applique pas/);
  });

  test("préserve l'absence de saut de ligne final", () => {
    expect(applyStrict("a", filePatch("x", "a", "b"))).toBe("b");
  });
});
