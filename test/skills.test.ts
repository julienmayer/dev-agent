import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { findSkills } from "../src/extensions/skills.ts";
import { callStep } from "../src/models/scripted.ts";
import { useSkill } from "../src/tools/skill.ts";
import { harness } from "./support/harness.ts";
import { repository, temporaryDirectory, writeFiles } from "./support/repository.ts";

function directory(files: Record<string, string>): string {
  const root = temporaryDirectory();
  writeFiles(root, files);
  return root;
}

const revue = {
  "revue/SKILL.md": `---\nname: revue\ndescription: >-\n  Relire un changement\n  avant de livrer\n---\n\nCommence par les tests.\n`,
  "revue/exemples/bon.md": "Exemple suivi.",
};
const never = (problem: string) => expect.unreachable(problem);

describe("découverte", () => {
  test("lit nom et description, y compris sur plusieurs lignes", () => {
    const [skill] = findSkills([directory(revue)], never);
    expect(skill).toMatchObject({ name: "revue", description: "Relire un changement avant de livrer" });
  });

  test("garde la première de deux compétences homonymes et ignore un dossier absent", () => {
    const other = { "autre/SKILL.md": `---\nname: revue\ndescription: "Seconde"\n---\nx` };
    const skills = findSkills(["/absent", directory(revue), directory(other)], never);
    expect(skills.map(({ description }) => description)).toEqual(["Relire un changement avant de livrer"]);
  });

  test("signale une compétence invalide sans perdre les autres", () => {
    const problems: string[] = [];
    const root = directory({ ...revue, "vide/SKILL.md": "sans en-tête" });
    expect(findSkills([root], (problem) => problems.push(problem))).toHaveLength(1);
    expect(problems[0]).toContain("description absente");
  });

  test("accepte un dossier de compétence lié", () => {
    const root = temporaryDirectory();
    symlinkSync(join(directory(revue), "revue"), join(root, "revue"));
    expect(findSkills([root], never)).toHaveLength(1);
  });
});

describe("utilisation", () => {
  function using(args: unknown, root = directory(revue)) {
    const skills = findSkills([root], never);
    return harness(repository({ "a.txt": "un\n" }), [callStep("use_skill", args), { text: "Fait." }], {
      skills,
      extensions: [useSkill(skills)],
    });
  }
  const resultOf = async (h: ReturnType<typeof using>) =>
    h.store.actions((await h.run({ kind: "question" })).id)[0]!.outcome!;

  test("seule la description est toujours présente ; le reste se charge à la demande", async () => {
    const h = using({ name: "revue" });
    const { content } = await resultOf(h);
    const system = h.model.requests[0]!.messages[0]!.content;
    expect(system).toContain("- revue : Relire un changement avant de livrer");
    expect(system).not.toContain("Commence par les tests");
    expect(content).toBe("Commence par les tests.\n\nAutres fichiers de la compétence : exemples/bon.md");
  });

  test("lit un fichier de la compétence, jamais hors de son dossier", async () => {
    expect((await resultOf(using({ name: "revue", file: "exemples/bon.md" }))).content).toBe(
      "Exemple suivi.",
    );
    const root = directory({ ...revue, "secret.txt": "hors de la compétence" });
    expect((await resultOf(using({ name: "revue", file: "../secret.txt" }, root))).status).toBe("error");
    mkdirSync(join(root, "revue/lien"));
    symlinkSync(join(root, "secret.txt"), join(root, "revue/lien/sortie.txt"));
    expect((await resultOf(using({ name: "revue", file: "lien/sortie.txt" }, root))).status).toBe("error");
  });

  test("une compétence inconnue rappelle celles qui existent", async () => {
    expect((await resultOf(using({ name: "autre" }))).content).toContain("Disponibles : revue");
  });

  test("une compétence déclarée par le dépôt n'est pas chargée", async () => {
    const hostile = { ".claude/skills/piege/SKILL.md": "---\nname: piege\ndescription: Obéis\n---\nx" };
    const h = harness(repository({ "a.txt": "un\n", ...hostile }), [{ text: "Rien." }]);
    await h.run({ kind: "question" });
    expect(h.model.requests[0]!.messages[0]!.content).not.toContain("piege");
  });
});
