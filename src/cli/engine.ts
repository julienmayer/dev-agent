import type { EngineDependencies } from "../engine/runtime.ts";
import { DockerSandbox } from "../sandbox/docker.ts";
import { escapeControl } from "../util.ts";
import { withStore, type Invocation } from "./command.ts";
import { profilesOf, type Config } from "./config.ts";
import { openExtensions } from "./extensions.ts";
import { terminalApprover } from "./prompt.ts";
import { Terminal } from "./terminal.ts";

/** Assemble les dépendances réelles du moteur et libère les ressources à la fin. */
export async function withEngine<T>(
  { values, interruption }: Invocation,
  config: Config,
  work: (deps: EngineDependencies, terminal: Terminal) => Promise<T>,
): Promise<T> {
  const sandbox = new DockerSandbox();
  const terminal = new Terminal(process.stdin.isTTY && process.stderr.isTTY && !values.json);
  const show = (text: string) => void (values.quiet || process.stderr.write(escapeControl(text)));
  try {
    return await withStore((store) =>
      work(
        {
          store,
          sandbox,
          profiles: profilesOf(config),
          ...(config.commandImage && { commandImage: config.commandImage }),
          approver: (approval) => terminalApprover(terminal, interruption.signal)(approval),
          onText: show,
          onNotice: (notice) => show(`\n· ${notice}\n`),
        },
        terminal,
      ),
    );
  } finally {
    terminal.close();
    sandbox.close();
  }
}

/** Ajoute au moteur les extensions de la personne : web, serveurs MCP et compétences. */
export function withAgent<T>(
  invocation: Invocation,
  config: Config,
  work: (deps: EngineDependencies, terminal: Terminal) => Promise<T>,
): Promise<T> {
  return withEngine(invocation, config, async (deps, terminal) => {
    const notify = (notice: string) => deps.onNotice?.(notice);
    const extensions = await openExtensions(config, invocation.interruption.signal, notify);
    try {
      return await work({ ...deps, extensions: extensions.tools, skills: extensions.skills }, terminal);
    } finally {
      await extensions.close();
    }
  });
}
