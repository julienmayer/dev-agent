import type { Approver } from "../engine/runtime.ts";
import type { Terminal } from "./terminal.ts";

/** Pose la question au terminal. Sans terminal, la demande reste ouverte et la session se suspend. */
export function terminalApprover(terminal: Terminal, signal: AbortSignal): Approver {
  if (!terminal.interactive) return async () => "suspended";
  return async ({ description }) => {
    process.stderr.write(`\n— Accord demandé —\n${description}\n`);
    terminal.discardTypedAhead();
    const question = "Autoriser cette action, une seule fois ? [oui/non/plus tard] ";
    const answer = await terminal.ask(question, signal);
    if (answer === undefined || /^(p|plus tard)$/i.test(answer.trim())) return "suspended";
    return /^(o|oui)$/i.test(answer.trim()) ? "granted" : "denied";
  };
}
