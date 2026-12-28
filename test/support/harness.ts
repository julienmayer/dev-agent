import { BUILTIN_PROFILES } from "../../src/checks.ts";
import { Engine } from "../../src/engine/engine.ts";
import type { ApprovalAnswer, Approver, EngineDependencies } from "../../src/engine/runtime.ts";
import type { ModelInfo } from "../../src/models/adapter.ts";
import { ScriptedModel, type Step } from "../../src/models/scripted.ts";
import { DEFAULT_LIMITS, type Limits, type Session, type TaskContract } from "../../src/state.ts";
import { Store } from "../../src/store.ts";
import { FakeSandbox } from "./sandbox.ts";
import { contract } from "./session.ts";

/** Répond à toute demande d'accord de la même façon, en gardant la trace des demandes. */
export function answering(answer: ApprovalAnswer): { approver: Approver; requests: string[] } {
  const requests: string[] = [];
  return { requests, approver: async (approval) => (requests.push(approval.description), answer) };
}

export interface Harness {
  store: Store;
  sandbox: FakeSandbox;
  deps: EngineDependencies;
  model: ScriptedModel;
  engine: Engine;
  run(contract?: Partial<TaskContract>, limits?: Partial<Limits>, signal?: AbortSignal): Promise<Session>;
}

/** Moteur complet sur un dépôt temporaire, avec faux modèle et faux bac à sable. */
export function harness(
  root: string,
  steps: readonly Step[],
  overrides: Partial<EngineDependencies> = {},
  info: Partial<ModelInfo> = {},
): Harness {
  const store = overrides.store ?? new Store(":memory:");
  const sandbox = new FakeSandbox();
  const model = new ScriptedModel(steps, info);
  const deps: EngineDependencies = {
    store,
    sandbox,
    profiles: BUILTIN_PROFILES,
    approver: answering("denied").approver,
    sleep: async () => {},
    ...overrides,
  };
  const engine = new Engine(deps, model);
  return {
    store,
    sandbox,
    deps,
    model,
    engine,
    run: async (partial, limits, signal = new AbortController().signal) => {
      const session = await engine.create(
        {
          repoPath: root,
          contract: contract(partial),
          limits: { ...DEFAULT_LIMITS, ...limits },
          repoMap: true,
        },
        signal,
      );
      return engine.drive(session.id, signal);
    },
  };
}
