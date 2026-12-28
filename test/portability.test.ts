import { describe, expect, test } from "vitest";
import type { ModelAdapter } from "../src/models/adapter.ts";
import { Engine } from "../src/engine/engine.ts";
import { OllamaModel } from "../src/models/ollama.ts";
import { OpenAIModel } from "../src/models/openai.ts";
import { ScriptedModel } from "../src/models/scripted.ts";
import { DEFAULT_LIMITS, type Permission } from "../src/state.ts";
import { sha256 } from "../src/util.ts";
import { harness } from "./support/harness.ts";
import { repository } from "./support/repository.ts";
import { tapResult } from "./support/sandbox.ts";
import { contract } from "./support/session.ts";
import {
  ollamaChunks,
  responsesEvents,
  sendEvents,
  sendLines,
  serve,
  type WireReply,
} from "./support/wire.ts";

const SOURCE = "v > 0\n";
const SCENARIO: WireReply[] = [
  {
    text: "Je lis.",
    calls: [
      { name: "read_file", arguments: { path: "a.js" } },
      { name: "read_file", arguments: { path: "../secret" } },
    ],
  },
  {
    calls: [
      {
        name: "edit_file",
        arguments: {
          path: "a.js",
          version: sha256(SOURCE).slice(0, 12),
          oldText: "v > 0",
          newText: "v >= 0",
        },
      },
    ],
  },
  { calls: [{ name: "run_check", arguments: { profile: "test" } }] },
  { text: "Corrigé." },
];

type Create = () => Promise<ModelAdapter>;
const adapters: [string, Create][] = [
  [
    "scripté",
    async () =>
      new ScriptedModel(
        SCENARIO.map(({ text = "", calls = [] }) => (r) => ({
          text,
          toolCalls: calls.map((c, i) => ({ id: `${r.callIdPrefix}-${i}`, ...c })),
        })),
      ),
  ],
  [
    "OpenAI Responses",
    async () => {
      let turn = 0;
      const { url } = await serve((_, response) =>
        sendEvents(response, responsesEvents(SCENARIO[turn++] ?? { text: "Fin." })),
      );
      return new OpenAIModel({
        model: "m",
        apiKey: "cle-factice",
        baseURL: url,
        pricing: { input: 1, cachedInput: 1, output: 1 },
      });
    },
  ],
  [
    "Ollama",
    async () => {
      let turn = 0;
      const { url } = await serve((_, response) =>
        sendLines(response, ollamaChunks(SCENARIO[turn++] ?? { text: "Fin." })),
      );
      return new OllamaModel({ model: "m", baseURL: url, contextTokens: 32_000 });
    },
  ],
];

/** Mêmes scénarios, mêmes contrats d'outils et mêmes droits, quel que soit l'adaptateur. */
describe.each(adapters)("portabilité : %s", (_name, create) => {
  async function play(granted: Permission[]) {
    const root = repository({ "a.js": SOURCE, "a.test.js": "" });
    const h = harness(root, []);
    h.sandbox.verdict = (files) =>
      files.get("a.js")!.includes(">=") ? tapResult({ passed: ["zéro"] }) : tapResult({ failed: ["zéro"] });
    const engine = new Engine(h.deps, await create());
    const signal = new AbortController().signal;
    const { id } = await engine.create(
      { repoPath: root, contract: contract({ granted }), limits: DEFAULT_LIMITS, repoMap: true },
      signal,
    );
    const session = await engine.drive(id, signal);
    return {
      session,
      codes: h.store
        .actions(id)
        .filter((a) => a.callId)
        .map((a) => [a.tool, a.outcome!.code ?? "ok"]),
    };
  }

  test("mène la même correction", async () => {
    const { session, codes } = await play(["edit", "check", "remote"]);
    expect(session).toMatchObject({ status: "succeeded", revision: 1, usage: { turns: 4, toolCalls: 4 } });
    expect(codes).toEqual([
      ["read_file", "ok"],
      ["read_file", "invalid_path"],
      ["edit_file", "ok"],
      ["run_check", "ok"],
    ]);
  });

  test("subit le même refus d'édition", async () => {
    const { session, codes } = await play(["check", "remote"]);
    expect(session.revision).toBe(0);
    expect(codes).toContainEqual(["edit_file", "denied"]);
  });
});
