import { describe, expect, test } from "vitest";
import { Candidate } from "../src/candidate.ts";
import { ftsQuery, isCurrent, Knowledge } from "../src/knowledge.ts";
import { newSession } from "./support/session.ts";

describe("notes durables", () => {
  const note = { scope: "*", source: "utilisateur", sourcePath: null, sourceHash: null };

  test("corriger et supprimer agissent aussi sur l'index", () => {
    const { store } = newSession({});
    const knowledge = new Knowledge(store);
    const { id } = knowledge.add({ ...note, content: "les remises sont tronquées" });
    knowledge.correct(id, "les remises sont arrondies");
    expect(knowledge.search("tronquées", "/x", 5)).toEqual([]);
    expect(knowledge.search("arrondies", "/x", 5)).toMatchObject([{ id, revision: 2 }]);
    knowledge.remove(id);
    expect(knowledge.search("arrondies", "/x", 5)).toEqual([]);
  });

  test("une note est limitée à sa portée et périme avec sa source", () => {
    const { store, session } = newSession({ "a.txt": "un" });
    const knowledge = new Knowledge(store);
    const candidate = new Candidate(store, session.id);
    const fact = knowledge.add({
      ...note,
      scope: "/depot",
      content: "valeur un",
      sourcePath: "a.txt",
      sourceHash: candidate.tree["a.txt"]!.hash,
    });
    expect(knowledge.search("valeur", "/ailleurs", 5)).toEqual([]);
    expect(isCurrent(fact, candidate)).toBe(true);
    store.addRevision(session.id, 0, "a.txt", Buffer.from("deux"), "a1");
    expect(isCurrent(fact, candidate)).toBe(false);
  });

  test("la requête ne transporte aucune syntaxe FTS", () => {
    expect(ftsQuery('a* OR "x" NEAR(b) -- été')).toBe('"or" OR "near" OR "été"');
  });
});
