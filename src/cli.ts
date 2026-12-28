#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { print, type Command } from "./cli/command.ts";
import { COMMANDS, EXIT_USAGE } from "./cli/commands.ts";
import { Interruption } from "./cli/interruption.ts";
import { HELP, parseCommandLine } from "./cli/options.ts";
import { packageFile } from "./cli/package.ts";
import { AgentError, errorMessage } from "./errors.ts";
import { redact } from "./secrets.ts";
import { escapeControl } from "./util.ts";

async function main(argv: readonly string[]): Promise<number> {
  try {
    const { command, args, values } = parseCommandLine(argv);
    if (values.version) return show(version());
    if (values.help || command === "help") return show(HELP);
    return await commandNamed(command)({ args, values, interruption: new Interruption() });
  } catch (error) {
    process.stderr.write(`erreur : ${escapeControl(redact(errorMessage(error)))}\n`);
    return error instanceof AgentError && error.code === "usage" ? EXIT_USAGE : 1;
  }
}

function commandNamed(name: string | undefined): Command {
  if (name === undefined) throw new AgentError("usage", "commande attendue, voir devagent --help");
  const command = Object.hasOwn(COMMANDS, name) ? COMMANDS[name] : undefined;
  if (!command) throw new AgentError("usage", `commande inconnue : ${name}`);
  return command;
}

function show(text: string): number {
  print(text);
  return 0;
}

function version(): string {
  const manifest = JSON.parse(readFileSync(packageFile("package.json"), "utf8")) as { version: string };
  return manifest.version;
}

process.exitCode = await main(process.argv.slice(2));
