import { EXIT_CODES } from "./report.ts";

/**
 * Suit les signaux d'arrêt. Le premier demande un arrêt propre, le second quitte aussitôt :
 * la session reste reprenable.
 */
export class Interruption {
  private controller = new AbortController();

  constructor() {
    process.on("SIGINT", () => this.stop());
    process.on("SIGTERM", () => this.stop());
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Rend un signal neuf : dans une conversation, Ctrl+C arrête la réponse en cours et non la suite. */
  renew(): AbortSignal {
    if (this.signal.aborted) this.controller = new AbortController();
    return this.signal;
  }

  private stop(): void {
    if (this.signal.aborted) process.exit(EXIT_CODES.cancelled);
    process.stderr.write("\nannulation en cours, vérification de l'action engagée…\n");
    this.controller.abort();
  }
}
