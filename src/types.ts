import { z } from "zod";

/**
 * Contrat interne de conversation. Ces types appartiennent à DevAgent :
 * aucun type d'un SDK fournisseur ne doit apparaître ici.
 */

export interface ToolCall {
  id: string;
  name: string;
  /** Donnée externe : l'outil la valide avec son schéma avant toute exécution. */
  arguments: unknown;
}

type NonEmptyArray<T> = [T, ...T[]];

export interface SystemMessage {
  role: "system";
  content: string;
}

export interface UserMessage {
  role: "user";
  content: string;
}

/** Un message assistant porte du texte, des appels, ou les deux. Jamais aucun des deux. */
export type AssistantMessage =
  | { role: "assistant"; content: string; toolCalls?: NonEmptyArray<ToolCall> }
  | { role: "assistant"; content?: never; toolCalls: NonEmptyArray<ToolCall> };

/** Résultat rattaché à l'identifiant de la demande, jamais au seul nom de l'outil. */
export interface ToolResult {
  role: "tool";
  toolCallId: string;
  /** Une chaîne vide est un résultat valide (fichier vide, par exemple). */
  content: string;
}

export type Message = SystemMessage | UserMessage | AssistantMessage | ToolResult;

export const MAX_MESSAGE_CHARS = 400_000;
export const MAX_TOOL_CALLS_PER_TURN = 16;

const text = z.string().max(MAX_MESSAGE_CHARS);
const toolCallSchema = z.strictObject({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(128),
  arguments: z.unknown(),
});

export const messageSchema = z.discriminatedUnion("role", [
  z.strictObject({ role: z.literal("system"), content: text }),
  z.strictObject({ role: z.literal("user"), content: text }),
  z
    .strictObject({
      role: z.literal("assistant"),
      content: text.optional(),
      toolCalls: z.array(toolCallSchema).min(1).max(MAX_TOOL_CALLS_PER_TURN).optional(),
    })
    .refine((m) => m.toolCalls !== undefined || (m.content !== undefined && m.content !== ""), {
      message: "un message assistant doit contenir du texte ou au moins un appel",
    }),
  z.strictObject({ role: z.literal("tool"), toolCallId: z.string().min(1), content: text }),
]);

export class HistoryError extends Error {
  override name = "HistoryError";
}

/** Valide une donnée inconnue comme message. */
export function parseMessage(value: unknown): Message {
  const parsed = messageSchema.safeParse(value);
  if (!parsed.success) throw new HistoryError(z.prettifyError(parsed.error));
  return parsed.data as Message;
}

/**
 * Vérifie la cohérence d'un historique : messages bien formés, identifiants
 * d'appel uniques, résultats ni orphelins ni dupliqués ni manquants.
 * `allowPending` tolère des appels sans résultat dans le dernier tour (reprise).
 */
export function validateHistory(
  values: readonly unknown[],
  options: { allowPending?: boolean } = {},
): Message[] {
  const calls: CallLedger = { seen: new Set(), pending: new Set() };
  const messages = values.map(parseMessage);
  messages.forEach((message, index) => {
    const problem =
      message.role === "tool" ? resultProblem(message, calls) : turnProblem(message, index, calls);
    if (problem) throw new HistoryError(`message ${index} : ${problem}`);
  });
  if (calls.pending.size > 0 && !options.allowPending) throw new HistoryError(missingResults(calls));
  return messages;
}

/** Appels déjà rencontrés, et ceux qui attendent encore leur résultat. */
interface CallLedger {
  seen: Set<string>;
  pending: Set<string>;
}

const missingResults = ({ pending }: CallLedger): string =>
  `résultats manquants pour ${[...pending].join(", ")}`;

function resultProblem({ toolCallId }: ToolResult, { pending }: CallLedger): string | undefined {
  return pending.delete(toolCallId) ? undefined : `résultat orphelin ou dupliqué pour l'appel ${toolCallId}`;
}

function turnProblem(
  message: Exclude<Message, ToolResult>,
  index: number,
  calls: CallLedger,
): string | undefined {
  if (calls.pending.size > 0) return missingResults(calls);
  if (message.role === "system" && index !== 0) return "une instruction système n'est admise qu'en tête";
  if (message.role !== "assistant") return undefined;
  for (const { id } of message.toolCalls ?? []) {
    if (calls.seen.has(id)) return `identifiant d'appel réutilisé ${id}`;
    calls.seen.add(id);
    calls.pending.add(id);
  }
  return undefined;
}

/** Construit un message assistant en refusant la variante vide. */
export function assistantMessage(content: string, toolCalls: readonly ToolCall[]): AssistantMessage {
  const [first, ...rest] = toolCalls;
  if (first) {
    return content === ""
      ? { role: "assistant", toolCalls: [first, ...rest] }
      : { role: "assistant", content, toolCalls: [first, ...rest] };
  }
  if (content === "") throw new HistoryError("réponse vide : ni texte ni appel d'outil");
  return { role: "assistant", content };
}
