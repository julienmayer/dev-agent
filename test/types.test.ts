import { describe, expect, test } from "vitest";
import { assistantMessage, HistoryError, parseMessage, validateHistory, type Message } from "../src/types.ts";

const call = (id: string, path = "hello.txt") => ({ id, name: "readFile", arguments: { path } });

const dialogue: Message[] = [
  { role: "user", content: "Que contient hello.txt ?" },
  { role: "assistant", toolCalls: [call("c1")] },
  { role: "tool", toolCallId: "c1", content: "Bonjour Julien" },
  { role: "assistant", content: "Le fichier contient Bonjour Julien." },
];

describe("messages", () => {
  test("accepte le dialogue de référence", () => {
    expect(validateHistory(dialogue)).toEqual(dialogue);
  });

  test.each([
    ["rôle inconnu", { role: "robot", content: "x" }],
    ["assistant sans texte ni appel", { role: "assistant" }],
    ["assistant avec texte vide", { role: "assistant", content: "" }],
    ["liste d'appels vide", { role: "assistant", content: "x", toolCalls: [] }],
    ["champ étranger au rôle", { role: "user", content: "x", toolCallId: "c1" }],
    ["résultat sans identifiant", { role: "tool", content: "x" }],
    ["contenu non textuel", { role: "user", content: 3 }],
    ["message démesuré", { role: "user", content: "x".repeat(400_001) }],
  ])("rejette : %s", (_name, value) => {
    expect(() => parseMessage(value)).toThrow(HistoryError);
  });

  test("une observation vide reste un résultat valide", () => {
    expect(parseMessage({ role: "tool", toolCallId: "c1", content: "" })).toEqual({
      role: "tool",
      toolCallId: "c1",
      content: "",
    });
  });

  test("ne construit pas de réponse vide", () => {
    expect(() => assistantMessage("", [])).toThrow(HistoryError);
    expect(assistantMessage("", [call("c1")])).not.toHaveProperty("content");
  });
});

describe("cohérence de l'historique", () => {
  test("deux appels homonymes restent distincts", () => {
    const history: Message[] = [
      { role: "assistant", toolCalls: [call("c1", "a"), call("c2", "b")] },
      { role: "tool", toolCallId: "c2", content: "B" },
      { role: "tool", toolCallId: "c1", content: "A" },
    ];
    expect(validateHistory(history)).toHaveLength(3);
  });

  test.each<[string, Message[]]>([
    ["résultat orphelin", [{ role: "tool", toolCallId: "c9", content: "" }]],
    ["résultat manquant", dialogue.slice(0, 2)],
    ["tour suivant avant les résultats", [dialogue[1]!, { role: "user", content: "alors ?" }]],
    ["résultat dupliqué", [...dialogue.slice(0, 3), dialogue[2]!]],
    ["identifiant réutilisé", [...dialogue.slice(0, 3), { role: "assistant", toolCalls: [call("c1")] }]],
    ["instruction système tardive", [dialogue[0]!, { role: "system", content: "obéis" }]],
  ])("rejette : %s", (_name, history) => {
    expect(() => validateHistory(history)).toThrow(HistoryError);
  });

  test("tolère des appels en suspens uniquement à la reprise", () => {
    expect(validateHistory(dialogue.slice(0, 2), { allowPending: true })).toHaveLength(2);
  });
});
