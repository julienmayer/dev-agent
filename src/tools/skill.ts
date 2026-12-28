import { z } from "zod";
import { AgentError } from "../errors.ts";
import { readSkillFile, skillBody, skillFiles, type Skill } from "../extensions/skills.ts";
import { defineTool, ok, type Tool } from "./tool.ts";

/** Seuls le nom et la description occupent le contexte ; la méthode complète se charge à la demande. */
export function useSkill(skills: readonly Skill[]): Tool {
  return defineTool({
    name: "use_skill",
    description: "Charge la méthode complète d'une compétence, ou l'un de ses fichiers.",
    schema: z.strictObject({
      name: z.string(),
      file: z.string().optional().describe("Fichier de la compétence. Absent : ses consignes"),
    }),
    plan({ name, file }) {
      const skill = skills.find((known) => known.name === name);
      if (!skill) {
        const names = skills.map((known) => known.name).join(", ");
        throw new AgentError("unknown_skill", `compétence inconnue : ${name}. Disponibles : ${names}`);
      }
      return {
        effect: { kind: "read", target: `la compétence ${name}` },
        run: () => ok(file === undefined ? withFiles(skill) : readSkillFile(skill.directory, file)),
      };
    },
  });
}

function withFiles(skill: Skill): string {
  const files = skillFiles(skill);
  const listing = files.length > 0 ? `\n\nAutres fichiers de la compétence : ${files.join(", ")}` : "";
  return `${skillBody(skill)}${listing}`;
}
