import { FREE, type GenerateRequest, type Generation, type ModelAdapter, type ModelInfo } from "./adapter.ts";

/** Réponse abrégée : le reste d'une génération terminée est complété. */
export type Reply = Pick<Generation, "text"> & Partial<Generation>;
export type Step = Reply | ((request: GenerateRequest) => Reply | Promise<Reply>);

/** Faux modèle déterministe. Chaque génération consomme une étape, qui peut dépendre des observations. */
export class ScriptedModel implements ModelAdapter {
  readonly requests: GenerateRequest[] = [];
  private readonly steps: Step[];
  private readonly info: ModelInfo;

  constructor(steps: readonly Step[], info: Partial<ModelInfo> = {}) {
    this.steps = [...steps];
    this.info = {
      id: "scripted:test",
      location: "local",
      endpoint: "mémoire",
      contextTokens: null,
      pricing: FREE,
      ...info,
    };
  }

  async describe(): Promise<ModelInfo> {
    return this.info;
  }

  async generate(request: GenerateRequest): Promise<Generation> {
    this.requests.push(request);
    const step = this.steps.shift() ?? { text: "Script terminé." };
    const reply = typeof step === "function" ? await step(request) : step;
    if (reply.text) request.onText(reply.text);
    return {
      finish: "complete",
      toolCalls: [],
      usage: { input: 0, cachedInput: 0, output: 0 },
      remoteId: null,
      timings: null,
      ...reply,
    };
  }
}

/** Étape demandant un seul appel d'outil. */
export function callStep(
  name: string,
  args: unknown | ((request: GenerateRequest) => unknown),
  text = "",
): Step {
  return (request) => ({
    text,
    toolCalls: [
      {
        id: `${request.callIdPrefix}-0`,
        name,
        arguments: typeof args === "function" ? (args as (r: GenerateRequest) => unknown)(request) : args,
      },
    ],
  });
}

/** Version la plus récente affichée par `read_file` pour un chemin. */
export function observedVersion(request: GenerateRequest, path: string): string {
  const versions = request.messages.flatMap((message) =>
    message.role === "tool" && message.content.startsWith(`${path} · `)
      ? (/version ([0-9a-f]+)/.exec(message.content)?.[1] ?? [])
      : [],
  );
  return versions.at(-1) ?? "0".repeat(12);
}
