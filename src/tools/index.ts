import { updatePlan } from "./plan.ts";
import { runCheckTool } from "./check.ts";
import { runCommand } from "./command.ts";
import { createFile, deleteFile, editFile } from "./edit.ts";
import { gitInspect } from "./git.ts";
import { repoMap } from "./map.ts";
import { searchNotes } from "./notes.ts";
import { readFile } from "./read.ts";
import { search } from "./search.ts";
import type { Permission, Session } from "../state.ts";
import type { Tool } from "./tool.ts";

const READING = [search, readFile, gitInspect, searchNotes];
const EDITING = [editFile, createFile, deleteFile];

/**
 * Outils proposés au modèle, extensions de la personne comprises.
 * Une question n'expose aucun outil d'écriture.
 */
export function toolsFor(session: Session, extensions: readonly Tool[] = []): Map<string, Tool> {
  const tools = [
    ...(session.config.repoMap ? [repoMap] : []),
    ...READING,
    ...(session.contract.kind === "question" ? [] : EDITING),
    ...(session.contract.kind === "chat" ? [updatePlan] : []),
    runCheckTool,
    runCommand,
    ...extensions.filter(({ permission }) => isOffered(session, permission)),
  ];
  return new Map(tools.map((tool) => [tool.definition.name, tool]));
}

/** Une tâche ponctuelle ne sort de la machine que si son mandat le prévoit. Une conversation peut demander. */
const isOffered = ({ contract }: Session, permission: Permission | undefined): boolean =>
  !permission || contract.kind === "chat" || contract.granted.includes(permission);
