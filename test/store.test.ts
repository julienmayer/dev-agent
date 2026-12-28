import { execFile } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import { Store } from "../src/store.ts";
import { temporaryDirectory } from "./support/repository.ts";
import { newSession } from "./support/session.ts";

describe("stockage", () => {
  test("le journal refuse modification et effacement partiel", () => {
    const { store, session } = newSession({ "a.txt": "un" });
    expect(() => store.db.exec("UPDATE events SET type = 'x'")).toThrow(/ajout seul/);
    expect(() => store.db.exec("DELETE FROM events")).toThrow(/ajout seul/);
    expect(store.events(session.id)).toHaveLength(1);
  });

  test("état et événement sont écrits ensemble ou pas du tout", () => {
    const { store, session } = newSession({ "a.txt": "un" });
    expect(() =>
      store.transaction(() => {
        store.setStatus(session.id, "failed", "x");
        throw new Error("panne");
      }),
    ).toThrow("panne");
    expect(store.session(session.id).status).toBe("running");
    expect(store.events(session.id)).toHaveLength(1);
  });

  test("un état terminal ne redémarre pas", () => {
    const { store, session } = newSession({});
    store.setStatus(session.id, "cancelled");
    expect(() => store.setStatus(session.id, "running")).toThrow(/transition interdite/);
  });

  test("une révision fondée sur une version dépassée est refusée", () => {
    const { store, session } = newSession({ "a.txt": "un" });
    store.addRevision(session.id, 0, "a.txt", Buffer.from("deux"), "a1");
    expect(() => store.addRevision(session.id, 0, "a.txt", Buffer.from("trois"), "a2")).toThrow(/révision 1/);
  });

  test("un reçu ne peut pas être enregistré deux fois", () => {
    const { store, session } = newSession({});
    const { id } = store.addAction({
      sessionId: session.id,
      turn: 1,
      callId: null,
      tool: "t",
      arguments: {},
      revision: 0,
    });
    store.finishAction(id, "done", { status: "ok", content: "", truncated: false }, 0);
    expect(() => store.finishAction(id, "done", { status: "ok", content: "", truncated: false }, 0)).toThrow(
      /déjà un reçu/,
    );
  });

  test("la purge efface la session et ses seuls contenus orphelins", () => {
    const { store, session } = newSession({ "a.txt": "commun", "b.txt": "propre" });
    const other = newSession({ "a.txt": "commun" }, {}, store).session;
    store.purge(session.id);
    expect(() => store.session(session.id)).toThrow(/inconnue/);
    expect(store.events(session.id)).toEqual([]);
    expect(store.blob(store.tree(other.id, 0)["a.txt"]!.hash).toString()).toBe("commun");
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM blobs").get()).toEqual({ n: 1 });
  });

  test("la base est privée et se rouvre sans perte", () => {
    const path = join(temporaryDirectory(), "etat", "devagent.db");
    const first = new Store(path);
    const { session } = newSession({ "a.txt": "un" }, {}, first);
    first.close();
    expect(statSync(path).mode & 0o077).toBe(0);
    const second = new Store(path);
    expect(second.session(session.id)).toEqual(session);
    second.close();
  });

  test("un verrou de processus mort est repris, un verrou vivant est respecté", () => {
    const { store, session } = newSession({});
    store.db.exec(`INSERT INTO pilot VALUES (1, 999999999, '${session.id}')`);
    store.acquirePilot(session.id);
    store.db.exec(`UPDATE pilot SET pid = ${process.ppid}`);
    expect(() => store.acquirePilot(session.id)).toThrow(/déjà pilotée/);
  });
});

describe("accords", () => {
  test("un accord ponctuel ne sert qu'une fois et pour une seule empreinte", () => {
    const { store, session } = newSession({});
    const approval = store.requestApproval(session.id, "empreinte", "action", 1000);
    expect(store.consumeApproval(session.id, "empreinte", "a")).toBe(false);
    store.decideApproval(approval.id, true);
    expect(store.consumeApproval(session.id, "autre", "a")).toBe(false);
    expect(store.consumeApproval(session.id, "empreinte", "a")).toBe(true);
    expect(store.consumeApproval(session.id, "empreinte", "a")).toBe(false);
  });

  test("un accord expiré ne vaut rien", () => {
    const { store, session } = newSession({});
    const approval = store.requestApproval(session.id, "empreinte", "action", -1);
    expect(() => store.decideApproval(approval.id, true)).toThrow(/expiré/);
  });
});

test("plusieurs processus peuvent ouvrir ensemble une base neuve", async () => {
  const path = join(temporaryDirectory(), "devagent.db");
  const start = Date.now() + 400; // laisse à tous le temps de démarrer, pour qu'ils ouvrent au même instant
  const script = `import { Store } from ${JSON.stringify(join(import.meta.dirname, "../src/store.ts"))};
    while (Date.now() < ${start});
    new Store(${JSON.stringify(path)}).close();`;
  const open = () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", script]);
  await expect(Promise.all(Array.from({ length: 6 }, open))).resolves.toHaveLength(6);
});
