import { DatabaseSync } from "node:sqlite";
import type { Candidate } from "./candidate.ts";
import { AgentError } from "./errors.ts";
import { redact } from "./secrets.ts";
import type { Store } from "./store.ts";

/** Fait durable, enregistré uniquement par une personne. L'agent peut le lire, jamais l'écrire. */
export interface Fact {
  id: number;
  /** Racine du dépôt concerné, ou `*` pour une préférence générale. */
  scope: string;
  content: string;
  source: string;
  /** Fichier dont le fait dépend : si son contenu change, le fait est périmé. */
  sourcePath: string | null;
  sourceHash: string | null;
  validatedAt: number;
  updatedAt: number;
  revision: number;
}

export type NewFact = Pick<Fact, "scope" | "content" | "source" | "sourcePath" | "sourceHash">;

export class Knowledge {
  private readonly db: DatabaseSync;

  constructor(store: Store) {
    this.db = store.db;
  }

  add(fact: NewFact): Fact {
    const now = Date.now();
    const { lastInsertRowid } = this.db
      .prepare(
        "INSERT INTO facts(scope, content, source, source_path, source_hash, validated_at, updated_at, revision) VALUES (?, ?, ?, ?, ?, ?, ?, 1)",
      )
      .run(fact.scope, redact(fact.content), fact.source, fact.sourcePath, fact.sourceHash, now, now);
    return this.get(Number(lastInsertRowid));
  }

  /** Corriger un fait le revalide et remplace son entrée dans l'index. */
  correct(id: number, content: string, sourceHash?: string | null): Fact {
    const fact = this.get(id);
    const now = Date.now();
    this.db
      .prepare(
        "UPDATE facts SET content = ?, source_hash = ?, validated_at = ?, updated_at = ?, revision = revision + 1 WHERE id = ?",
      )
      .run(redact(content), sourceHash === undefined ? fact.sourceHash : sourceHash, now, now, id);
    return this.get(id);
  }

  remove(id: number): void {
    this.get(id);
    this.db.prepare("DELETE FROM facts WHERE id = ?").run(id);
    this.db.exec("INSERT INTO facts_fts(facts_fts) VALUES ('optimize')"); // élimine les termes supprimés de l'index
  }

  get(id: number): Fact {
    const row = this.db.prepare("SELECT * FROM facts WHERE id = ?").get(id);
    if (!row) throw new AgentError("unknown_fact", `note inconnue : ${id}`);
    return toFact(row);
  }

  list(scope?: string): Fact[] {
    const rows = scope
      ? this.db.prepare("SELECT * FROM facts WHERE scope IN (?, '*') ORDER BY id").all(scope)
      : this.db.prepare("SELECT * FROM facts ORDER BY id").all();
    return rows.map(toFact);
  }

  search(query: string, scope: string, limit: number): Fact[] {
    const match = ftsQuery(query);
    if (!match) return [];
    return this.db
      .prepare(
        "SELECT facts.* FROM facts_fts JOIN facts ON facts.id = facts_fts.rowid WHERE facts_fts MATCH ? AND scope IN (?, '*') ORDER BY bm25(facts_fts) LIMIT ?",
      )
      .all(match, scope, limit)
      .map(toFact);
  }
}

function toFact(row: Record<string, unknown>): Fact {
  return {
    id: Number(row["id"]),
    scope: String(row["scope"]),
    content: String(row["content"]),
    source: String(row["source"]),
    sourcePath: row["source_path"] === null ? null : String(row["source_path"]),
    sourceHash: row["source_hash"] === null ? null : String(row["source_hash"]),
    validatedAt: Number(row["validated_at"]),
    updatedAt: Number(row["updated_at"]),
    revision: Number(row["revision"]),
  };
}

/** Un fait lié à un fichier n'est restitué que si ce fichier n'a pas changé depuis sa validation. */
export function isCurrent(fact: Fact, candidate: Candidate): boolean {
  return fact.sourcePath === null || candidate.tree[fact.sourcePath]?.hash === fact.sourceHash;
}

/** Termes cités et reliés par OR : aucune syntaxe FTS5 ne peut venir de la requête. */
export function ftsQuery(text: string): string {
  const terms = text.toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [];
  return [...new Set(terms)]
    .slice(0, 32)
    .map((term) => `"${term}"`)
    .join(" OR ");
}

export interface Passage {
  path: string;
  line: number;
  text: string;
}

/** Découpe un document en sections, chacune localisée par sa première ligne. */
export function sections(path: string, text: string): Passage[] {
  const passages: Passage[] = [];
  text.split("\n").forEach((line, index) => {
    if (passages.length === 0 || /^#{1,6}\s/.test(line)) passages.push({ path, line: index + 1, text: line });
    else passages.at(-1)!.text += `\n${line}`;
  });
  return passages.filter((passage) => passage.text.trim() !== "");
}

/**
 * Index BM25 en mémoire. Il est reconstruit depuis la révision interrogée : une
 * source modifiée ou supprimée ne peut donc pas y survivre.
 */
export function searchPassages(passages: readonly Passage[], query: string, limit: number): Passage[] {
  const match = ftsQuery(query);
  if (!match) return [];
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE VIRTUAL TABLE passages USING fts5(path, text, tokenize='unicode61 remove_diacritics 2')");
    const insert = db.prepare("INSERT INTO passages(rowid, path, text) VALUES (?, ?, ?)");
    passages.forEach((passage, index) => insert.run(index + 1, passage.path, passage.text));
    return db
      .prepare("SELECT rowid FROM passages WHERE passages MATCH ? ORDER BY bm25(passages) LIMIT ?")
      .all(match, limit)
      .map((row) => passages[Number(row["rowid"]) - 1]!);
  } finally {
    db.close();
  }
}
