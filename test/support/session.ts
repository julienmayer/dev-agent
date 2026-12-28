import { DEFAULT_LIMITS, type Session, type TaskContract } from "../../src/state.ts";
import { Store } from "../../src/store.ts";

export function contract(overrides: Partial<TaskContract> = {}): TaskContract {
  return {
    kind: "change",
    objective: "Corriger le défaut",
    constraints: [],
    granted: ["edit", "check"],
    scope: [],
    protectedPaths: [],
    requiredChecks: ["test"],
    preserveApi: false,
    ...overrides,
  };
}

/** Session en mémoire, sans dépôt Git, pour les tests qui n'en ont pas besoin. */
export function newSession(
  files: Record<string, string>,
  overrides: Partial<TaskContract> = {},
  store = new Store(":memory:"),
): { store: Store; session: Session } {
  const session = store.createSession({
    repoPath: "/depot",
    contract: contract(overrides),
    config: { model: "scripted", limits: DEFAULT_LIMITS, repoMap: true, head: null, excluded: [] },
    files: new Map(
      Object.entries(files).map(([path, content]) => [
        path,
        { content: Buffer.from(content), executable: false },
      ]),
    ),
  });
  return { store, session };
}
