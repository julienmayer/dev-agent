import { ModelError } from "./adapter.ts";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** « Local » est une garantie : le code ne quitte pas la machine. */
export function requireLoopback(url: string): void {
  if (LOOPBACK.has(new URL(url).hostname)) return;
  throw new ModelError("not_local", `le mode local exige une adresse de bouclage, pas ${url}`, {
    retryable: false,
    usageUnknown: false,
  });
}
