import { z } from "zod";
import { defineTool, ok } from "./tool.ts";

const stepSchema = z.strictObject({
  title: z.string().trim().min(1).max(200),
  state: z.enum(["todo", "doing", "done"]),
});
const planSchema = z.strictObject({ steps: z.array(stepSchema).min(1).max(20) });

const MARKS = { todo: "[ ]", doing: "[~]", done: "[x]" };

/** Le journal conserve chaque plan : aucun autre stockage n'est nécessaire. */
export const updatePlan = defineTool({
  name: "update_plan",
  description:
    "Note ou met à jour le plan d'un travail en plusieurs étapes. Envoie toujours la liste complète, avec l'état de chaque étape.",
  schema: planSchema,
  plan({ steps }) {
    const lines = steps.map(({ title, state }) => `${MARKS[state]} ${title}`);
    return { effect: { kind: "read", target: "le plan de travail" }, run: () => ok(lines.join("\n")) };
  },
});
