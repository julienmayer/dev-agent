import { spawn } from "node:child_process";
import { join } from "node:path";
import { temporaryDirectory } from "./repository.ts";

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Lance la vraie CLI dans un processus séparé, avec un état local propre à chaque test. */
export function cli(
  env: Record<string, string> = {},
  input: readonly string[] = [],
): (...args: string[]) => Promise<CliResult> {
  const home = temporaryDirectory();
  const entry = join(import.meta.dirname, "../../src/cli.ts");
  return (...args) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", entry, ...args], {
        env: { PATH: process.env["PATH"] ?? "", HOME: home, DEVAGENT_HOME: home, ...env },
        stdio: "pipe",
      });
      child.stdin.on("error", () => {}); // une commande peut finir sans lire son entrée
      child.stdin.end(input.map((line) => `${line}\n`).join(""));
      const result: CliResult = { code: null, stdout: "", stderr: "" };
      child.stdout.on("data", (chunk) => (result.stdout += String(chunk)));
      child.stderr.on("data", (chunk) => (result.stderr += String(chunk)));
      child.on("error", reject);
      child.on("close", (code) => resolve({ ...result, code }));
    });
}
