import { join } from "node:path";
import { AgentError } from "../errors.ts";
import { Store } from "../store.ts";
import { homeDirectory } from "./config.ts";
import type { Interruption } from "./interruption.ts";
import type { Values } from "./options.ts";

export interface Invocation {
  args: string[];
  values: Values;
  interruption: Interruption;
}

/** Une commande rend son code de sortie. */
export type Command = (invocation: Invocation) => Promise<number>;

export const print = (text: string): void => void process.stdout.write(`${text}\n`);

export function required(args: readonly string[], index: number, name: string): string {
  const value = args[index]?.trim();
  if (!value) throw new AgentError("usage", `argument attendu : ${name}`);
  return value;
}

export async function withStore<T>(work: (store: Store) => Promise<T> | T): Promise<T> {
  const store = new Store(join(homeDirectory(), "devagent.db"));
  try {
    return await work(store);
  } finally {
    store.close();
  }
}
