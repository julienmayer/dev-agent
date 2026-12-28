import { createInterface, type Interface } from "node:readline";

/** Lit l'entrée standard ligne à ligne. Une seule interface sert la conversation et les accords. */
export class Terminal {
  readonly interactive: boolean;
  private lines: Interface | undefined;
  private readonly waiting: string[] = [];
  private deliver: ((line: string | undefined) => void) | undefined;
  private ended = false;

  constructor(interactive: boolean) {
    this.interactive = interactive;
  }

  /** Rend la ligne suivante, ou `undefined` si l'entrée est terminée ou l'attente annulée. */
  async ask(question: string, signal: AbortSignal): Promise<string | undefined> {
    const lines = this.open();
    if (this.interactive) {
      lines.setPrompt(question);
      lines.prompt();
    }
    const cancel = () => this.settle(undefined);
    signal.addEventListener("abort", cancel, { once: true });
    try {
      return await this.next(signal);
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  /** Oublie les lignes tapées d'avance : elles ne peuvent pas répondre à une question encore inconnue. */
  discardTypedAhead(): void {
    this.waiting.length = 0;
  }

  close(): void {
    this.lines?.close();
  }

  private next(signal: AbortSignal): Promise<string | undefined> {
    const ready = this.waiting.shift();
    if (ready !== undefined || this.ended || signal.aborted) return Promise.resolve(ready);
    return new Promise((resolve) => (this.deliver = resolve));
  }

  private settle(line: string | undefined): void {
    const { deliver } = this;
    this.deliver = undefined;
    if (deliver) deliver(line);
    else if (line !== undefined) this.waiting.push(line);
  }

  private open(): Interface {
    if (this.lines) return this.lines;
    const output = this.interactive ? { output: process.stderr } : {};
    this.lines = createInterface({ input: process.stdin, ...output });
    this.lines.on("line", (line) => this.settle(line));
    this.lines.on("SIGINT", () => process.kill(process.pid, "SIGINT"));
    this.lines.on("close", () => {
      this.ended = true;
      this.settle(undefined);
    });
    return this.lines;
  }
}
