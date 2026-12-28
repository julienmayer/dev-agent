import { describe, expect, test } from "vitest";
import { buildContext, estimateTokens, type ContextInput } from "../src/engine/context.ts";
import { systemPrompt } from "../src/engine/prompt.ts";
import type { Action } from "../src/state.ts";
import { validateHistory, type Message } from "../src/types.ts";
import { newSession } from "./support/session.ts";

const { session } = newSession({}, { preserveApi: true });
const system = systemPrompt(session, ["test"]);

function turns(count: number, size: number): Pick<ContextInput, "history" | "actions"> {
  const history: Message[] = [];
  const actions: Action[] = [];
  for (let i = 0; i < count; i++) {
    const callId = `c${i}`;
    const content = `f${i}.js résultat ${"x".repeat(size)}`;
    history.push({
      role: "assistant",
      content: `hypothèse ${i}`,
      toolCalls: [{ id: callId, name: "search", arguments: { query: `q${i}` } }],
    });
    history.push({ role: "tool", toolCallId: callId, content });
    actions.push({
      id: callId,
      sessionId: "s",
      turn: i,
      callId,
      tool: "search",
      arguments: { query: `q${i}` },
      revision: 0,
      status: "done",
      attempt: 1,
      outcome: { status: "ok", content, truncated: false },
    });
  }
  return { history, actions };
}

const build = (overrides: Partial<ContextInput>) =>
  buildContext({
    system,
    opening: "Corriger zéro",
    history: [],
    tools: [],
    contextTokens: 4000,
    outputTokens: 500,
    actions: [],
    tree: {},
    evidence: [],
    revision: 0,
    ...overrides,
  });

describe("contexte", () => {
  test("une fenêtre réduite conserve contrainte d'API, objectif et couples appel-résultat", () => {
    const { messages, tokens, droppedGroups } = build(turns(20, 900));
    expect(droppedGroups).toBeGreaterThan(5);
    expect(tokens).toBeLessThanOrEqual(3500);
    expect(messages[0]!.content).toContain("Ne pas modifier l'API publique");
    expect(messages[1]!.content).toBe("Corriger zéro");
    expect(messages[2]!.content).toContain("Synthèse");
    expect(messages[2]!.content).toContain('search {"query":"q0"} → f0.js');
    expect(() => validateHistory(messages)).not.toThrow();
  });

  test("sans synthèse, les mêmes tours sont omis", () => {
    const { messages } = build({ ...turns(20, 900), summarize: false });
    expect(JSON.stringify(messages)).not.toContain("Synthèse");
  });

  test("raccourcit un résultat géant plutôt que de dépasser", () => {
    const { messages } = build(turns(1, 60_000));
    expect(messages.at(-1)!.content).toContain("raccourci faute de place");
    expect(estimateTokens(JSON.stringify(messages))).toBeLessThan(3500);
  });

  test("échoue clairement si le minimum ne tient pas", () => {
    expect(() => build({ opening: "x".repeat(60_000) })).toThrow(/contexte minimal/);
  });

  test("invalide les lectures périmées et retire les doublons", () => {
    const action = (callId: string, tool: string, evidence: Record<string, string>): Action => ({
      id: callId,
      sessionId: "s",
      turn: 1,
      callId,
      tool,
      arguments: { path: "a" },
      revision: 0,
      status: "done",
      attempt: 1,
      outcome: { status: "ok", content: "", truncated: false, evidence },
    });
    const history: Message[] = ["r1", "s1", "s2"].flatMap((id): Message[] => [
      { role: "assistant", toolCalls: [{ id, name: "x", arguments: {} }] },
      { role: "tool", toolCallId: id, content: `contenu ${id}` },
    ]);
    const { messages, staleReads, duplicates } = build({
      history,
      actions: [
        action("r1", "read_file", { path: "a", hash: "ancien" }),
        action("s1", "search", {}),
        action("s2", "search", {}),
      ],
      tree: { a: { hash: "nouveau", executable: false } },
    });
    expect([staleReads, duplicates]).toEqual([1, 1]);
    const contents = messages.filter((m) => m.role === "tool").map((m) => m.content);
    expect(contents).toEqual([
      expect.stringContaining("périmée"),
      expect.stringContaining("doublon"),
      "contenu s2",
    ]);
  });
});
