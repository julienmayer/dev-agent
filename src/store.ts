import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { AgentError } from "./errors.ts";
import { MIGRATIONS } from "./migrations.ts";
import {
  emptyUsage,
  TRANSITIONS,
  type Action,
  type Approval,
  type Evidence,
  type Session,
  type SessionConfig,
  type SessionEvent,
  type SessionStatus,
  type StoredEvent,
  type TaskContract,
  type Tree,
} from "./state.ts";
import { parseMessage, type Message } from "./types.ts";
import { newId, sha256 } from "./util.ts";
import type { RepoFile } from "./workspace/paths.ts";

type Row = Record<string, SQLInputValue>;

const SQLITE_BUSY = 5;
const WAL_ATTEMPTS = 100;
const WAL_RETRY_MS = 20;

const isBusy = (error: unknown): boolean => (error as { errcode?: number }).errcode === SQLITE_BUSY;

export class Store {
  readonly db: DatabaseSync;
  private depth = 0;

  constructor(path: string) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const fresh = !existsSync(path);
      this.db = new DatabaseSync(path);
      if (fresh) chmodSync(path, 0o600);
    } else {
      this.db = new DatabaseSync(path);
    }
    this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL; PRAGMA secure_delete = ON;");
    this.enableWriteAheadLog();
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  /**
   * SQLite n'applique pas son délai d'attente à ce changement de mode quand deux processus
   * créent la base ensemble : l'un échoue aussitôt. Il suffit alors de recommencer.
   */
  private enableWriteAheadLog(): void {
    for (let attempt = 1; ; attempt++) {
      try {
        return this.db.exec("PRAGMA journal_mode = WAL");
      } catch (error) {
        if (!isBusy(error) || attempt === WAL_ATTEMPTS) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WAL_RETRY_MS);
      }
    }
  }

  private migrate(): void {
    const version = () =>
      (this.db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version() > MIGRATIONS.length) {
      throw new AgentError("store_too_recent", "la base provient d'une version plus récente de DevAgent");
    }
    this.transaction(() => {
      for (let v = version(); v < MIGRATIONS.length; v++) {
        this.db.exec(MIGRATIONS[v]!);
        this.db.exec(`PRAGMA user_version = ${v + 1}`);
      }
    });
  }

  /** Transaction courte et synchrone : aucune inférence, aucun test, aucune attente à l'intérieur. */
  transaction<T>(work: () => T): T {
    if (this.depth > 0) return work();
    this.db.exec("BEGIN IMMEDIATE");
    this.depth++;
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.depth--;
    }
  }

  private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }
  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }
  private run(sql: string, ...params: SQLInputValue[]): number {
    return Number(this.db.prepare(sql).run(...params).changes);
  }

  // --- Journal -------------------------------------------------------------

  append(sessionId: string, event: SessionEvent): void {
    const { type, ...payload } = event;
    this.run(
      "INSERT INTO events(session_id, type, payload, at) VALUES (?, ?, ?, ?)",
      sessionId,
      type,
      JSON.stringify(payload),
      Date.now(),
    );
  }

  events(sessionId: string): StoredEvent[] {
    return this.all("SELECT * FROM events WHERE session_id = ? ORDER BY seq", sessionId).map(
      (r) =>
        ({
          seq: Number(r["seq"]),
          at: Number(r["at"]),
          type: r["type"],
          ...JSON.parse(String(r["payload"])),
        }) as StoredEvent,
    );
  }

  // --- Sessions ------------------------------------------------------------

  createSession(input: {
    repoPath: string;
    contract: TaskContract;
    config: SessionConfig;
    files: ReadonlyMap<string, RepoFile>;
  }): Session {
    const id = newId("s");
    const now = Date.now();
    this.transaction(() => {
      this.run(
        "INSERT INTO sessions VALUES (?, 'running', NULL, ?, ?, ?, 0, ?, ?, ?)",
        id,
        input.repoPath,
        JSON.stringify(input.contract),
        JSON.stringify(input.config),
        JSON.stringify(emptyUsage()),
        now,
        now,
      );
      const tree: Tree = {};
      for (const [path, file] of input.files) {
        tree[path] = { hash: this.putBlob(file.content), executable: file.executable };
      }
      this.run("INSERT INTO revisions VALUES (?, 0, ?, NULL)", id, JSON.stringify(tree));
      this.append(id, {
        type: "session.created",
        model: input.config.model,
        kind: input.contract.kind,
        files: input.files.size,
        excluded: input.config.excluded.length,
      });
    });
    return this.session(id);
  }

  session(id: string): Session {
    const r = this.get("SELECT * FROM sessions WHERE id = ?", id);
    if (!r) throw new AgentError("unknown_session", `session inconnue : ${id}`);
    return toSession(r);
  }

  sessions(): Session[] {
    return this.all("SELECT * FROM sessions ORDER BY created_at DESC, rowid DESC").map(toSession);
  }

  setStatus(id: string, to: SessionStatus, reason: string | null = null): void {
    this.transaction(() => {
      const from = this.session(id).status;
      if (from === to) return;
      if (!TRANSITIONS[from].includes(to)) {
        throw new AgentError("invalid_transition", `transition interdite : ${from} vers ${to}`);
      }
      this.run(
        "UPDATE sessions SET status = ?, reason = ?, updated_at = ? WHERE id = ?",
        to,
        reason,
        Date.now(),
        id,
      );
      this.append(id, { type: "session.status", from, to, reason });
    });
  }

  updateUsage(id: string, change: (usage: Session["usage"]) => void): void {
    this.transaction(() => {
      const { usage } = this.session(id);
      change(usage);
      this.run(
        "UPDATE sessions SET usage = ?, updated_at = ? WHERE id = ?",
        JSON.stringify(usage),
        Date.now(),
        id,
      );
    });
  }

  updateLimits(id: string, limits: Session["config"]["limits"]): void {
    this.transaction(() => {
      const { config } = this.session(id);
      this.run("UPDATE sessions SET config = ? WHERE id = ?", JSON.stringify({ ...config, limits }), id);
      this.append(id, { type: "session.limits", limits });
    });
  }

  /** Efface une session, son journal et les contenus qui ne servent plus à aucune autre. */
  purge(id: string): void {
    this.transaction(() => {
      this.session(id);
      this.run("DELETE FROM sessions WHERE id = ?", id);
      for (const table of ["events", "messages", "actions", "revisions", "evidence", "approvals"]) {
        this.run(`DELETE FROM ${table} WHERE session_id = ?`, id);
      }
      const used = new Set<string>();
      for (const r of this.all("SELECT tree FROM revisions")) {
        for (const entry of Object.values(JSON.parse(String(r["tree"])) as Tree)) used.add(entry.hash);
      }
      for (const r of this.all("SELECT hash FROM blobs")) {
        if (!used.has(String(r["hash"]))) this.run("DELETE FROM blobs WHERE hash = ?", r["hash"]!);
      }
    });
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  }

  // --- Verrou de pilote ----------------------------------------------------

  /** Une seule session active par base. Un verrou laissé par un processus mort est repris. */
  acquirePilot(sessionId: string): void {
    this.transaction(() => {
      const r = this.get("SELECT pid, session_id FROM pilot WHERE slot = 1");
      const pid = Number(r?.["pid"] ?? 0);
      if (r && pid !== process.pid && processAlive(pid)) {
        throw new AgentError(
          "pilot_busy",
          `la session ${String(r["session_id"])} est déjà pilotée par le processus ${pid}`,
        );
      }
      this.run("INSERT OR REPLACE INTO pilot VALUES (1, ?, ?)", process.pid, sessionId);
    });
  }

  releasePilot(): void {
    this.run("DELETE FROM pilot WHERE pid = ?", process.pid);
  }

  // --- Messages ------------------------------------------------------------

  addMessage(sessionId: string, message: Message): number {
    return this.transaction(() => {
      const index = Number(
        this.get("SELECT COUNT(*) AS n FROM messages WHERE session_id = ?", sessionId)!["n"],
      );
      this.run("INSERT INTO messages VALUES (?, ?, ?)", sessionId, index, JSON.stringify(message));
      this.append(sessionId, { type: "message.added", index, role: message.role });
      return index;
    });
  }

  messages(sessionId: string): Message[] {
    return this.all("SELECT message FROM messages WHERE session_id = ? ORDER BY idx", sessionId).map((r) =>
      parseMessage(JSON.parse(String(r["message"]))),
    );
  }

  // --- Contenus et révisions ----------------------------------------------

  private putBlob(content: Uint8Array): string {
    const hash = sha256(content);
    this.run("INSERT OR IGNORE INTO blobs VALUES (?, ?)", hash, content);
    return hash;
  }

  blob(hash: string): Buffer {
    const r = this.get("SELECT content FROM blobs WHERE hash = ?", hash);
    if (!r) throw new AgentError("missing_blob", `contenu absent : ${hash}`);
    return Buffer.from(r["content"] as Uint8Array);
  }

  tree(sessionId: string, revision: number): Tree {
    const r = this.get("SELECT tree FROM revisions WHERE session_id = ? AND number = ?", sessionId, revision);
    if (!r) throw new AgentError("missing_revision", `révision absente : ${revision}`);
    return JSON.parse(String(r["tree"])) as Tree;
  }

  /** Crée la révision suivante. À appeler dans la transaction qui enregistre aussi le reçu. */
  addRevision(
    sessionId: string,
    expected: number,
    path: string,
    /** `null` supprime le fichier. */
    content: Uint8Array | null,
    actionId: string,
  ): number {
    const { revision } = this.session(sessionId);
    if (revision !== expected) {
      throw new AgentError("revision_conflict", `le candidat est à la révision ${revision}, pas ${expected}`);
    }
    const tree = this.tree(sessionId, revision);
    if (content === null) delete tree[path];
    else tree[path] = { hash: this.putBlob(content), executable: tree[path]?.executable ?? false };
    const next = revision + 1;
    this.run("INSERT INTO revisions VALUES (?, ?, ?, ?)", sessionId, next, JSON.stringify(tree), actionId);
    this.run("UPDATE sessions SET revision = ?, updated_at = ? WHERE id = ?", next, Date.now(), sessionId);
    this.append(sessionId, { type: "revision.created", revision: next, actionId, path });
    return next;
  }

  // --- Actions -------------------------------------------------------------

  addAction(
    input: Pick<Action, "sessionId" | "turn" | "callId" | "tool" | "arguments" | "revision">,
  ): Action {
    const id = newId("a");
    this.run(
      "INSERT INTO actions VALUES (?, ?, ?, ?, ?, ?, ?, 'requested', 0, NULL)",
      id,
      input.sessionId,
      input.turn,
      input.callId,
      input.tool,
      JSON.stringify(input.arguments ?? null),
      input.revision,
    );
    return this.action(id);
  }

  action(id: string): Action {
    const r = this.get("SELECT * FROM actions WHERE id = ?", id);
    if (!r) throw new AgentError("unknown_action", `action inconnue : ${id}`);
    return toAction(r);
  }

  actions(sessionId: string): Action[] {
    return this.all("SELECT * FROM actions WHERE session_id = ? ORDER BY rowid", sessionId).map(toAction);
  }

  /** Révision produite par une action, si son effet a bien été enregistré. */
  revisionOf(actionId: string): number | undefined {
    const r = this.get("SELECT number FROM revisions WHERE action_id = ?", actionId);
    return r && Number(r["number"]);
  }

  /** Persiste l'intention et ses préconditions avant tout effet. */
  markIntent(id: string, revision: number): Action {
    return this.transaction(() => {
      this.run(
        "UPDATE actions SET status = 'intent', attempt = attempt + 1, revision = ? WHERE id = ?",
        revision,
        id,
      );
      const action = this.action(id);
      this.append(action.sessionId, {
        type: "action.intent",
        actionId: id,
        tool: action.tool,
        attempt: action.attempt,
        revision,
      });
      return action;
    });
  }

  /** Reçu : l'issue de l'action et le message de résultat corrélé sont enregistrés ensemble. */
  finishAction(
    id: string,
    status: Action["status"],
    outcome: NonNullable<Action["outcome"]>,
    durationMs: number,
  ): void {
    this.transaction(() => {
      const action = this.action(id);
      if (action.outcome) throw new AgentError("duplicate_receipt", `l'action ${id} possède déjà un reçu`);
      this.run(
        "UPDATE actions SET status = ?, outcome = ? WHERE id = ?",
        status,
        JSON.stringify(outcome),
        id,
      );
      this.append(action.sessionId, {
        type: "action.finished",
        actionId: id,
        status,
        code: outcome.code ?? null,
        durationMs,
      });
      if (action.callId !== null) {
        this.addMessage(action.sessionId, {
          role: "tool",
          toolCallId: action.callId,
          content: outcome.content,
        });
      }
    });
  }

  // --- Preuves -------------------------------------------------------------

  addEvidence(input: Omit<Evidence, "id">): Evidence {
    const id = newId("e");
    this.transaction(() => {
      this.run(
        "INSERT INTO evidence VALUES (?, ?, ?, ?, ?, ?)",
        id,
        input.sessionId,
        input.revision,
        input.profile,
        JSON.stringify(input.targets),
        JSON.stringify(input.outcome),
      );
      this.append(input.sessionId, {
        type: "check.recorded",
        evidenceId: id,
        revision: input.revision,
        profile: input.profile,
        verdict: input.outcome.verdict,
      });
    });
    return { id, ...input };
  }

  evidence(sessionId: string): Evidence[] {
    return this.all("SELECT * FROM evidence WHERE session_id = ? ORDER BY rowid", sessionId).map((r) => ({
      id: String(r["id"]),
      sessionId,
      revision: Number(r["revision"]),
      profile: String(r["profile"]),
      targets: JSON.parse(String(r["targets"])) as string[],
      outcome: JSON.parse(String(r["outcome"])) as Evidence["outcome"],
    }));
  }

  // --- Accords -------------------------------------------------------------

  requestApproval(sessionId: string, fingerprint: string, description: string, ttlMs: number): Approval {
    return this.transaction(() => {
      const id = newId("p");
      this.run(
        "INSERT INTO approvals VALUES (?, ?, ?, ?, 'pending', 1, ?)",
        id,
        sessionId,
        fingerprint,
        description,
        Date.now() + ttlMs,
      );
      this.append(sessionId, { type: "approval.requested", approvalId: id, fingerprint });
      return this.approval(id);
    });
  }

  approval(id: string): Approval {
    const r = this.get("SELECT * FROM approvals WHERE id = ?", id);
    if (!r) throw new AgentError("unknown_approval", `accord inconnu : ${id}`);
    return toApproval(r);
  }

  approvals(sessionId: string): Approval[] {
    return this.all("SELECT * FROM approvals WHERE session_id = ? ORDER BY rowid", sessionId).map(toApproval);
  }

  decideApproval(id: string, granted: boolean): void {
    this.transaction(() => {
      const approval = this.approval(id);
      if (approval.status !== "pending") {
        throw new AgentError("approval_decided", `l'accord ${id} est déjà ${approval.status}`);
      }
      if (granted && approval.expiresAt <= Date.now()) {
        throw new AgentError("approval_expired", `la demande ${id} a expiré`);
      }
      this.run("UPDATE approvals SET status = ? WHERE id = ?", granted ? "granted" : "denied", id);
      this.append(approval.sessionId, {
        type: "approval.decided",
        approvalId: id,
        decision: granted ? "granted" : "denied",
      });
    });
  }

  /** Consomme un usage si l'accord vise exactement cette action et reste valide. */
  consumeApproval(sessionId: string, fingerprint: string, actionId: string): boolean {
    return this.transaction(() => {
      const r = this.get(
        "SELECT * FROM approvals WHERE session_id = ? AND fingerprint = ? AND status = 'granted' AND remaining_uses > 0 AND expires_at > ? LIMIT 1",
        sessionId,
        fingerprint,
        Date.now(),
      );
      if (!r) return false;
      const approval = toApproval(r);
      const left = approval.remainingUses - 1;
      this.run(
        "UPDATE approvals SET remaining_uses = ?, status = ? WHERE id = ?",
        left,
        left === 0 ? "consumed" : "granted",
        approval.id,
      );
      this.append(sessionId, { type: "approval.consumed", approvalId: approval.id, actionId });
      return true;
    });
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function toSession(r: Row): Session {
  return {
    id: String(r["id"]),
    status: r["status"] as SessionStatus,
    reason: r["reason"] === null ? null : String(r["reason"]),
    repoPath: String(r["repo_path"]),
    contract: JSON.parse(String(r["contract"])) as TaskContract,
    config: JSON.parse(String(r["config"])) as SessionConfig,
    revision: Number(r["revision"]),
    usage: JSON.parse(String(r["usage"])) as Session["usage"],
    createdAt: Number(r["created_at"]),
    updatedAt: Number(r["updated_at"]),
  };
}

function toAction(r: Row): Action {
  return {
    id: String(r["id"]),
    sessionId: String(r["session_id"]),
    turn: Number(r["turn"]),
    callId: r["call_id"] === null ? null : String(r["call_id"]),
    tool: String(r["tool"]),
    arguments: JSON.parse(String(r["arguments"])) as unknown,
    revision: Number(r["revision"]),
    status: r["status"] as Action["status"],
    attempt: Number(r["attempt"]),
    outcome: r["outcome"] === null ? null : (JSON.parse(String(r["outcome"])) as Action["outcome"]),
  };
}

function toApproval(r: Row): Approval {
  return {
    id: String(r["id"]),
    sessionId: String(r["session_id"]),
    fingerprint: String(r["fingerprint"]),
    description: String(r["description"]),
    status: r["status"] as Approval["status"],
    remainingUses: Number(r["remaining_uses"]),
    expiresAt: Number(r["expires_at"]),
  };
}
