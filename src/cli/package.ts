import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** Chemin d'un fichier livré avec DevAgent, depuis les sources comme depuis `dist`. */
export function packageFile(relative: string): string {
  let directory = import.meta.dirname;
  while (!existsSync(join(directory, "package.json"))) directory = dirname(directory);
  return join(directory, relative);
}
