import { describe, expect, test } from "vitest";
import { FREE, ModelError, type GenerateRequest, type ModelAdapter } from "../src/models/adapter.ts";
import { OllamaModel } from "../src/models/ollama.ts";
import { OpenAIModel } from "../src/models/openai.ts";
import { ollamaChunks, responsesEvents, sendEvents, sendLines, serve, type Handler } from "./support/wire.ts";

const signal = new AbortController().signal;
const pricing = { input: 1, cachedInput: 0.1, output: 4 };
const openai = (baseURL: string) => new OpenAIModel({ model: "m", apiKey: "cle-factice", baseURL, pricing });
const local = (baseURL: string) =>
  new OpenAIModel({ provider: "local", model: "m", apiKey: "local", baseURL, pricing });
const ollama = (baseURL: string) => new OllamaModel({ model: "m", baseURL, contextTokens: 8192 });

function request(overrides: Partial<GenerateRequest> = {}): GenerateRequest {
  return {
    messages: [
      { role: "system", content: "règles" },
      { role: "user", content: "question" },
    ],
    tools: [],
    maxOutputTokens: 100,
    callIdPrefix: "t1",
    signal,
    onText: () => {},
    ...overrides,
  };
}

const twoReads = {
  calls: [
    { name: "read_file", arguments: { path: "a.js" } },
    { name: "read_file", arguments: { path: "b é.js" } },
  ],
};

async function failureOf(promise: Promise<unknown>): Promise<ModelError> {
  const error = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ModelError);
  return error as ModelError;
}

describe("OpenAI Responses", () => {
  test("ne suit aucune redirection : le code n'atteint que la destination accordée", async () => {
    const elsewhere = await serve((_, response) => sendEvents(response, responsesEvents({ text: "fin" })));
    const { url } = await serve(
      (_, response) => void response.writeHead(307, { location: `${elsewhere.url}/responses` }).end(),
    );
    expect((await failureOf(openai(url).generate(request()))).code).toBe("connection");
    expect(elsewhere.exchanges).toHaveLength(0);
  });

  test("assemble des appels entrelacés dans l'ordre et garde call_id", async () => {
    const events = responsesEvents(twoReads);
    const { url, exchanges } = await serve((_, response) => sendEvents(response, events));
    const generation = await openai(url).generate(request());
    expect(generation.toolCalls.map((c) => c.arguments)).toEqual([{ path: "a.js" }, { path: "b é.js" }]);
    expect(generation.toolCalls.every((c) => c.id.startsWith("call_"))).toBe(true);
    expect(generation.usage).toEqual({ input: 100, cachedInput: 40, output: 10 });
    expect(exchanges[0]!.body).toMatchObject({ store: false, stream: true, max_output_tokens: 100 });
  });

  test("renvoie chaque résultat avec le call_id d'origine", async () => {
    const { url, exchanges } = await serve((_, response) =>
      sendEvents(response, responsesEvents({ text: "fin" })),
    );
    await openai(url).generate(
      request({
        messages: [
          { role: "user", content: "q" },
          {
            role: "assistant",
            content: "je lis",
            toolCalls: [{ id: "call_x", name: "read_file", arguments: { path: "a" } }],
          },
          { role: "tool", toolCallId: "call_x", content: "" },
        ],
      }),
    );
    expect(exchanges[0]!.body["input"]).toEqual([
      { role: "user", content: "q" },
      { role: "assistant", content: "je lis" },
      { type: "function_call", call_id: "call_x", name: "read_file", arguments: '{"path":"a"}' },
      { type: "function_call_output", call_id: "call_x", output: "" },
    ]);
  });

  test("un flux coupé après des arguments complets n'est pas une réponse", async () => {
    const events = responsesEvents(twoReads).slice(0, -1);
    const { url } = await serve((_, response) => sendEvents(response, events));
    expect(await failureOf(openai(url).generate(request()))).toMatchObject({
      code: "stream_interrupted",
      retryable: true,
      usageUnknown: true,
    });
  });

  test("une réponse incomplète ne rend aucun appel", async () => {
    const events = responsesEvents(twoReads);
    const last = events.at(-1)!;
    events[events.length - 1] = {
      type: "response.incomplete",
      response: { ...last["response"], incomplete_details: { reason: "max_output_tokens" } },
    };
    const { url } = await serve((_, response) => sendEvents(response, events));
    expect(await openai(url).generate(request())).toMatchObject({ finish: "length", toolCalls: [] });
  });

  test("des fragments incohérents invalident le flux", async () => {
    const events = responsesEvents(twoReads).map((e) =>
      e["type"].endsWith("arguments.delta") ? { ...e, delta: "?" } : e,
    );
    const { url } = await serve((_, response) => sendEvents(response, events));
    expect((await failureOf(openai(url).generate(request()))).code).toBe("stream_corrupted");
  });

  test.each([
    [429, { code: "rate_limit_exceeded" }, true],
    [429, { code: "insufficient_quota" }, false],
    [503, {}, true],
    [401, { code: "invalid_api_key" }, false],
    [400, {}, false],
  ])("HTTP %i %j : une seule requête, relance %s", async (status, error, retryable) => {
    const { url, exchanges } = await serve((_, response) => {
      response.writeHead(status, { "content-type": "application/json", "retry-after": "7" });
      response.end(JSON.stringify({ error: { message: "refus", ...error } }));
    });
    expect(await failureOf(openai(url).generate(request()))).toMatchObject({
      retryable,
      usageUnknown: false,
      retryAfterMs: 7000,
    });
    expect(exchanges).toHaveLength(1);
  });
});

describe("Ollama natif", () => {
  test("reconstruit les appels dans l'ordre avec une clé interne", async () => {
    const { url, exchanges } = await serve((_, response) =>
      sendLines(response, ollamaChunks({ text: "Je lis é.", ...twoReads })),
    );
    let shown = "";
    const generation = await ollama(url).generate(request({ onText: (delta) => (shown += delta) }));
    expect(generation).toMatchObject({
      finish: "complete",
      text: "Je lis é.",
      usage: { input: 100, cachedInput: 40, output: 10 },
      toolCalls: [
        { id: "t1-0", arguments: { path: "a.js" } },
        { id: "t1-1", arguments: { path: "b é.js" } },
      ],
    });
    expect(shown).toBe("Je lis é.");
    expect(exchanges[0]!.body).toMatchObject({
      truncate: false,
      think: false,
      options: { num_ctx: 8192, num_predict: 100 },
    });
  });

  test.each<[string, (chunks: Record<string, any>[]) => unknown[], string]>([
    ["sans fragment final", (c) => c.slice(0, -1), "stream_interrupted"],
    [
      "motif de fin inconnu",
      (c) => [...c.slice(0, -1), { ...c.at(-1), done_reason: "load" }],
      "unknown_finish",
    ],
    ["erreur en cours de flux", (c) => [c[0], { error: "panne" }], "ollama_error"],
    ["relais distant", (c) => c.map((x) => ({ ...x, remote_host: "https://ailleurs" })), "not_local"],
  ])("refuse un flux %s", async (_name, alter, code) => {
    const { url } = await serve((_, response) => sendLines(response, alter(ollamaChunks(twoReads))));
    expect((await failureOf(ollama(url).generate(request()))).code).toBe(code);
  });

  test("une génération coupée par la limite ne rend aucun appel", async () => {
    const chunks = ollamaChunks(twoReads);
    chunks.at(-1)!["done_reason"] = "length";
    const { url } = await serve((_, response) => sendLines(response, chunks));
    expect(await ollama(url).generate(request())).toMatchObject({ finish: "length", toolCalls: [] });
  });

  test("le mode local refuse toute adresse distante et toute redirection", async () => {
    expect(() => ollama("https://ollama.example.com")).toThrow(/bouclage/);
    const { url } = await serve(
      (_, response) => void response.writeHead(307, { location: "http://exemple.invalid/" }).end(),
    );
    expect((await failureOf(ollama(url).generate(request()))).code).toBe("connection");
  });
});

describe("échecs annoncés par le fournisseur", () => {
  const openaiFailure = async (event: Record<string, unknown>) => {
    const { url } = await serve((_, response) => sendEvents(response, [event]));
    return failureOf(openai(url).generate(request()));
  };

  test.each([
    ["server_error", true],
    ["rate_limit_exceeded", true],
    ["invalid_prompt", false],
  ])("OpenAI : %s, relance possible : %s", async (code, retryable) => {
    const error = { code, message: "motif" };
    const failure = await openaiFailure({
      type: "response.failed",
      response: { id: "r", status: "failed", error },
    });
    expect(failure).toMatchObject({ code, message: "motif", retryable, usageUnknown: true });
  });

  test("OpenAI : une erreur au milieu du flux peut être relancée", async () => {
    const failure = await openaiFailure({ type: "error", code: "coupure", message: "flux interrompu" });
    expect(failure).toMatchObject({ retryable: true, usageUnknown: true });
  });

  test.each([
    [404, false],
    [429, true],
    [503, true],
  ])("Ollama : HTTP %i, relance possible : %s", async (status, retryable) => {
    const { url } = await serve((_, response) => void response.writeHead(status).end("motif"));
    const failure = await failureOf(ollama(url).generate(request()));
    expect(failure).toMatchObject({ code: `http_${status}`, retryable, usageUnknown: false });
    expect(failure.message).toContain("motif");
  });
});

describe("annulation", () => {
  const hang: Handler = (_, response) => void response.write("\n");
  test.each([
    ["openai", openai],
    ["ollama", ollama],
  ] as [string, (url: string) => ModelAdapter][])("%s : coupe la requête en cours", async (_name, create) => {
    const { url } = await serve(hang);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const failure = await failureOf(create(url).generate(request({ signal: controller.signal })));
    expect(failure.usageUnknown).toBe(true);
  });
});

test("un modèle local ne coûte rien", async () => {
  const { url } = await serve(() => {});
  expect(await ollama(url).describe(signal)).toMatchObject({
    location: "local",
    contextTokens: 40_960,
    pricing: FREE,
  });
});

describe("serveur local compatible", () => {
  test("se déclare local et refuse toute autre adresse que la boucle locale", async () => {
    expect(await local("http://127.0.0.1:8000/v1").describe()).toMatchObject({
      id: "local:m",
      location: "local",
    });
    expect(() => local("https://exemple.invalid/v1")).toThrow("adresse de bouclage");
  });
});
