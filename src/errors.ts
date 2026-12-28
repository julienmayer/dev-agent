/**
 * - transient : réessayer dans les limites fixées ;
 * - permanent : diagnostic précis, une décision différente est nécessaire ;
 * - unknown   : l'effet a pu avoir lieu, il faut observer l'état réel avant toute relance.
 */
export type ErrorKind = "transient" | "permanent" | "unknown";

export class AgentError extends Error {
  override name = "AgentError";
  readonly code: string;
  readonly kind: ErrorKind;

  constructor(code: string, message: string, kind: ErrorKind = "permanent", options?: ErrorOptions) {
    super(message, options);
    this.code = code;
    this.kind = kind;
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
