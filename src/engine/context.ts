import { AgentError } from "../errors.ts";
import type { ToolDefinition } from "../models/adapter.ts";
import type { Action, Evidence, Tree } from "../state.ts";
import type { Message } from "../types.ts";
import { canonicalJson } from "../util.ts";
import { isRequest } from "./exchange.ts";

/** Estimation prudente : un token pour trois octets UTF-8. */
export function estimateTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 3);
}

const MESSAGE_OVERHEAD = 8;
const SAFETY_MARGIN = 0.05;
const messageTokens = (message: Message): number =>
  estimateTokens(JSON.stringify(message)) + MESSAGE_OVERHEAD;
const totalTokens = (messages: readonly Message[]): number =>
  messages.reduce((sum, m) => sum + messageTokens(m), 0);

export interface ContextInput {
  system: string;
  /** Demande de l'utilisateur, complétée par la carte et le contrôle initial. */
  opening: string;
  history: readonly Message[];
  tools: readonly ToolDefinition[];
  contextTokens: number;
  outputTokens: number;
  actions: readonly Action[];
  tree: Tree;
  evidence: readonly Evidence[];
  revision: number;
  /** Faux pour mesurer l'apport de la synthèse : les vieux tours sont alors simplement omis. */
  summarize?: boolean;
}

export interface BuiltContext {
  messages: Message[];
  tokens: number;
  droppedGroups: number;
  staleReads: number;
  duplicates: number;
}

/** Compose la requête à neuf depuis l'état de référence. L'historique durable n'est jamais modifié. */
export function buildContext(input: ContextInput): BuiltContext {
  const toolTokens = estimateTokens(JSON.stringify(input.tools));
  const available =
    input.contextTokens - input.outputTokens - Math.ceil(input.contextTokens * SAFETY_MARGIN) - toolTokens;
  const { messages: refreshed, staleReads, duplicates } = refresh(input);
  const { messages: fitted, droppedGroups } = dropOldTurns(input, groupTurns(refreshed), available);
  const messages = shrinkResults(fitted, available);
  const tokens = totalTokens(messages);
  if (tokens > available) {
    throw new AgentError(
      "context_overflow",
      `le contexte minimal (${tokens} tokens estimés) dépasse la place disponible (${available})`,
    );
  }
  return { messages, tokens: tokens + toolTokens, droppedGroups, staleReads, duplicates };
}

/** Retire les tours les plus anciens jusqu'à ce que le reste tienne. Le dernier tour est toujours gardé. */
function dropOldTurns(
  input: ContextInput,
  groups: readonly Message[][],
  available: number,
): { messages: Message[]; droppedGroups: number } {
  for (let dropped = 0; ; dropped++) {
    const messages = compose(input, groups.slice(0, dropped), groups.slice(dropped));
    if (totalTokens(messages) <= available || groups.length - dropped <= 1) {
      return { messages, droppedGroups: dropped };
    }
  }
}

function compose(input: ContextInput, dropped: readonly Message[][], kept: readonly Message[][]): Message[] {
  const omitted = dropped.flat();
  // La demande en cours reste toujours présente mot pour mot, même après de nombreux tours.
  const request = kept.flat().some(isRequest) ? undefined : omitted.findLast(isRequest);
  const summary: Message[] =
    dropped.length > 0 && input.summarize !== false
      ? [{ role: "user", content: summarize(input, omitted) }]
      : [];
  return [
    { role: "system", content: input.system },
    { role: "user", content: input.opening },
    ...summary,
    ...(request ? [request] : []),
    ...kept.flat(),
  ];
}

/** Un appel et ses résultats forment un groupe indissociable. */
function groupTurns(messages: readonly Message[]): Message[][] {
  const groups: Message[][] = [];
  for (const message of messages) {
    if (message.role === "tool") groups.at(-1)!.push(message);
    else groups.push([message]);
  }
  return groups;
}

/** Remplace les lectures périmées et les doublons par une mention courte. */
function refresh({ history, actions, tree }: ContextInput): {
  messages: Message[];
  staleReads: number;
  duplicates: number;
} {
  const byCall = new Map(actions.map((action) => [action.callId, action]));
  const latest = latestCalls(actions);
  let staleReads = 0;
  let duplicates = 0;
  const messages = history.map((message): Message => {
    const action = message.role === "tool" ? byCall.get(message.toolCallId) : undefined;
    if (message.role !== "tool" || action?.outcome?.status !== "ok") return message;
    if (isStaleRead(action, tree)) {
      staleReads++;
      return {
        ...message,
        content: `[lecture périmée : ${pathRead(action)} a changé depuis, le relire si nécessaire]`,
      };
    }
    if (latest.get(requestKey(action)) !== action.callId) {
      duplicates++;
      return {
        ...message,
        content: "[doublon : le résultat le plus récent de cette demande figure plus loin]",
      };
    }
    return message;
  });
  return { messages, staleReads, duplicates };
}

/** Dernier appel réussi pour chaque demande distincte. */
function latestCalls(actions: readonly Action[]): Map<string, string> {
  const succeeded = actions.filter((action) => action.callId && action.outcome?.status === "ok");
  return new Map(succeeded.map((action) => [requestKey(action), action.callId!]));
}

const pathRead = (action: Action): string => String(action.outcome?.evidence?.["path"]);

const isStaleRead = (action: Action, tree: Tree): boolean =>
  action.tool === "read_file" && tree[pathRead(action)]?.hash !== action.outcome?.evidence?.["hash"];

/** Même outil, mêmes arguments, même révision : le résultat est le même. */
export function requestKey(action: Pick<Action, "tool" | "arguments" | "revision">): string {
  return canonicalJson([action.tool, action.arguments, action.revision]);
}

const MAX_SUMMARY_LINES = 40;

/**
 * Synthèse des tours retirés, établie depuis le journal et non par le modèle :
 * elle ne peut donc ni inventer un fait ni réécrire une contrainte.
 */
function summarize({ actions, evidence, revision }: ContextInput, dropped: readonly Message[]): string {
  return [
    `[moteur] Synthèse des tours précédents, retirés faute de place. Révision courante : ${revision}.`,
    ...section("Demandes de la personne :", dropped.filter(isRequest).map(requestLine)),
    ...section("Plan en cours :", currentPlan(actions)),
    ...section("Actions effectuées :", droppedActions(actions, dropped).map(actionLine)),
    ...section("Contrôles :", evidence.map(checkLine)),
    ...section("Hypothèses énoncées, non vérifiées :", dropped.flatMap(hypothesisLine)),
  ].join("\n");
}

const section = (title: string, lines: readonly string[]): string[] =>
  lines.length > 0 ? [title, ...lines.slice(-MAX_SUMMARY_LINES).map((line) => `- ${line}`)] : [];

function droppedActions(actions: readonly Action[], dropped: readonly Message[]): Action[] {
  const calls = new Set(dropped.flatMap((message) => (message.role === "tool" ? [message.toolCallId] : [])));
  return actions.filter(({ callId, outcome }) => callId !== null && calls.has(callId) && outcome);
}

/** Dernier plan noté par le modèle : il doit survivre au retrait des vieux tours. */
function currentPlan(actions: readonly Action[]): string[] {
  const last = actions.findLast(({ tool, outcome }) => tool === "update_plan" && outcome?.status === "ok");
  return last ? last.outcome!.content.split("\n") : [];
}

const requestLine = (message: Message): string => (message.content ?? "").replace(/\s+/g, " ").slice(0, 400);

function actionLine({ tool, arguments: args, outcome }: Action): string {
  const { status, code, content } = outcome!;
  const result = status === "ok" ? firstLine(content) : `${status} ${code ?? ""}`;
  return `${tool} ${JSON.stringify(args).slice(0, 160)} → ${result.slice(0, 160)}`;
}

function checkLine({ profile, revision, outcome }: Evidence): string {
  const failing = outcome.failedTests.slice(0, 5).join(" ; ");
  return `${profile} sur la révision ${revision} : ${outcome.verdict}${failing && ` (${failing})`}`;
}

const hypothesisLine = (message: Message): string[] =>
  message.role === "assistant" && message.content ? [message.content.replace(/\s+/g, " ").slice(0, 240)] : [];

const firstLine = (text: string): string => text.split("\n", 1)[0]!;

/** Dernier recours : raccourcit les résultats les plus longs du groupe restant. */
function shrinkResults(messages: readonly Message[], available: number): Message[] {
  const out = [...messages];
  for (let excess = totalTokens(out) - available; excess > 0; excess = totalTokens(out) - available) {
    const sizes = out.map((m) => (m.role === "tool" ? m.content.length : 0));
    const index = sizes.indexOf(Math.max(...sizes));
    const target = out[index]!;
    if (target.role !== "tool" || target.content.length < 400) break;
    const keep = Math.max(
      200,
      Math.min(Math.floor(target.content.length / 2), target.content.length - excess * 3),
    );
    out[index] = {
      ...target,
      content: `${target.content.slice(0, keep)}\n[résultat raccourci faute de place : demander une plage plus courte]`,
    };
  }
  return out;
}
