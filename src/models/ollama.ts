import { z } from "zod";
import type { Message, ToolCall } from "../types.ts";
import {
  FREE,
  ModelError,
  type GenerateRequest,
  type Generation,
  type ModelAdapter,
  type ModelInfo,
  type ModelUsage,
} from "./adapter.ts";
import { argumentsObject } from "./arguments.ts";
import { requireLoopback } from "./loopback.ts";

export interface OllamaOptions {
  model: string;
  baseURL?: string;
  /** Fenêtre demandée au serveur, à garder égale à la limite de contexte de la session. */
  contextTokens: number;
  temperature?: number;
  seed?: number;
}

const DEFAULT_BASE_URL = "http://127.0.0.1:11434";
const MAX_LINE_CHARS = 4 * 1024 * 1024;

const chunkSchema = z.object({
  message: z
    .object({
      content: z.string().default(""),
      tool_calls: z
        .array(z.object({ function: z.object({ name: z.string(), arguments: z.unknown() }) }))
        .optional(),
    })
    .optional(),
  remote_host: z.string().optional(),
  error: z.string().optional(),
  done: z.boolean().default(false),
  done_reason: z.string().optional(),
  load_duration: z.number().optional(),
  prompt_eval_count: z.number().optional(),
  prompt_eval_cached_count: z.number().optional(),
  prompt_eval_duration: z.number().optional(),
  eval_count: z.number().optional(),
  eval_duration: z.number().optional(),
});
type Chunk = z.infer<typeof chunkSchema>;

const showSchema = z.object({
  capabilities: z.array(z.string()).default([]),
  model_info: z.record(z.string(), z.unknown()).default({}),
  remote_host: z.string().optional(),
  remote_model: z.string().optional(),
});

/** Adaptateur Ollama natif, strictement local : ni relais distant, ni redirection, ni basculement. */
export class OllamaModel implements ModelAdapter {
  private readonly options: OllamaOptions;
  private readonly baseURL: string;
  private info: ModelInfo | undefined;

  constructor(options: OllamaOptions) {
    this.options = options;
    this.baseURL = (options.baseURL ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    requireLoopback(this.baseURL);
  }

  async describe(signal: AbortSignal): Promise<ModelInfo> {
    if (this.info) return this.info;
    const { model } = this.options;
    const show = showSchema.parse(await (await this.post("/api/show", { model }, signal)).json());
    const refuse = (code: string, message: string) =>
      new ModelError(code, message, { retryable: false, usageUnknown: false });
    if (show.remote_host || show.remote_model) {
      throw refuse("not_local", `${model} est relayé vers un service distant`);
    }
    if (!show.capabilities.includes("tools")) {
      throw refuse("missing_capability", `${model} ne sait pas appeler d'outils`);
    }
    const length = Object.entries(show.model_info).find(([key]) => key.endsWith(".context_length"))?.[1];
    this.info = {
      id: `ollama:${model}`,
      location: "local",
      endpoint: this.baseURL,
      contextTokens: typeof length === "number" ? length : null,
      pricing: FREE,
    };
    return this.info;
  }

  async generate(request: GenerateRequest): Promise<Generation> {
    const response = await this.post("/api/chat", this.chatBody(request), request.signal);
    try {
      return await consume(response, request);
    } catch (error) {
      throw toStreamError(error, request.signal);
    }
  }

  private chatBody({ messages, tools, maxOutputTokens }: GenerateRequest): Record<string, unknown> {
    const { model, contextTokens, temperature = 0, seed } = this.options;
    return {
      model,
      messages: toNative(messages),
      tools: tools.map((tool) => ({ type: "function", function: tool })),
      stream: true,
      think: false,
      truncate: false, // un dépassement doit échouer, jamais amputer le contexte en silence
      options: {
        num_ctx: contextTokens,
        num_predict: maxOutputTokens,
        temperature,
        ...(seed !== undefined && { seed }),
      },
    };
  }

  private async post(path: string, body: unknown, signal: AbortSignal): Promise<Response> {
    let response: Response;
    try {
      response = await fetch(this.baseURL + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal,
        redirect: "error",
      });
    } catch (error) {
      if (signal.aborted) {
        throw new ModelError("cancelled", "génération interrompue", {
          retryable: false,
          usageUnknown: false,
          cause: error,
        });
      }
      throw new ModelError("connection", `Ollama injoignable sur ${this.baseURL}`, {
        retryable: true,
        usageUnknown: false,
        cause: error,
      });
    }
    if (response.ok) return response;
    const detail = (await response.text()).slice(0, 500);
    throw new ModelError(`http_${response.status}`, `Ollama a répondu ${response.status} : ${detail}`, {
      retryable: response.status === 429 || response.status >= 500,
      usageUnknown: false,
    });
  }
}

function toNative(messages: readonly Message[]): unknown[] {
  const names = new Map<string, string>();
  return messages.map((message) => {
    if (message.role === "tool") {
      return {
        role: "tool",
        content: message.content,
        tool_name: names.get(message.toolCallId),
        tool_call_id: message.toolCallId,
      };
    }
    if (message.role !== "assistant") return { role: message.role, content: message.content };
    const calls = message.toolCalls?.map((call, index) => {
      names.set(call.id, call.name);
      return {
        id: call.id,
        function: { index, name: call.name, arguments: argumentsObject(call.arguments) },
      };
    });
    return { role: "assistant", content: message.content ?? "", ...(calls && { tool_calls: calls }) };
  });
}

/** Reconstruit la réponse dans l'ordre et exige un dernier fragment `done` avec un motif connu. */
async function consume(response: Response, { callIdPrefix, onText }: GenerateRequest): Promise<Generation> {
  let text = "";
  const toolCalls: ToolCall[] = [];
  for await (const line of lines(response)) {
    const chunk = parseChunk(line);
    const { content = "", tool_calls: calls = [] } = chunk.message ?? {};
    if (content) {
      text += content;
      onText(content);
    }
    // Clé interne par tour et position : l'identifiant natif n'est pas garanti par toutes les versions.
    for (const { function: call } of calls) {
      toolCalls.push({
        id: `${callIdPrefix}-${toolCalls.length}`,
        name: call.name,
        arguments: call.arguments,
      });
    }
    if (chunk.done) return terminal(chunk, text, toolCalls);
  }
  throw new ModelError("stream_interrupted", "le flux s'est arrêté sans fragment final", {
    retryable: true,
    usageUnknown: true,
  });
}

function parseChunk(line: string): Chunk {
  const chunk = chunkSchema.parse(JSON.parse(line));
  if (chunk.error) {
    throw new ModelError("ollama_error", chunk.error, { retryable: false, usageUnknown: true });
  }
  if (chunk.remote_host) {
    throw new ModelError("not_local", "la réponse provient d'un relais distant", {
      retryable: false,
      usageUnknown: true,
    });
  }
  return chunk;
}

function toStreamError(error: unknown, signal: AbortSignal): ModelError {
  if (error instanceof ModelError) return error;
  if (signal.aborted) {
    return new ModelError("cancelled", "génération interrompue", {
      retryable: false,
      usageUnknown: true,
      cause: error,
    });
  }
  return new ModelError("stream_interrupted", `flux Ollama invalide ou coupé : ${String(error)}`, {
    retryable: true,
    usageUnknown: true,
    cause: error,
  });
}

function terminal(chunk: Chunk, text: string, toolCalls: ToolCall[]): Generation {
  const finish = finishOf(chunk);
  return {
    finish,
    text,
    toolCalls: finish === "complete" ? toolCalls : [],
    usage: usageOf(chunk),
    remoteId: null,
    timings: {
      loadMs: milliseconds(chunk.load_duration),
      promptMs: milliseconds(chunk.prompt_eval_duration),
      outputMs: milliseconds(chunk.eval_duration),
    },
  };
}

function finishOf({ done_reason: reason }: Chunk): "complete" | "length" {
  if (reason === "stop" || reason === "tool_calls") return "complete";
  if (reason === "length") return "length";
  throw new ModelError("unknown_finish", `motif de fin inattendu : ${reason ?? "absent"}`, {
    retryable: true,
    usageUnknown: true,
  });
}

function usageOf({
  prompt_eval_count: input,
  prompt_eval_cached_count: cachedInput = 0,
  eval_count: output,
}: Chunk): ModelUsage | null {
  return input === undefined || output === undefined ? null : { input, cachedInput, output };
}

const milliseconds = (nanoseconds = 0): number => Math.round(nanoseconds / 1e6);

async function* lines(response: Response): AsyncGenerator<string> {
  if (!response.body) return;
  let buffer = "";
  for await (const part of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += part;
    if (buffer.length > MAX_LINE_CHARS) throw new Error("fragment trop long");
    const complete = buffer.split("\n");
    buffer = complete.pop()!;
    yield* complete.filter((line) => line.trim() !== "");
  }
  // Un reste sans saut de ligne est accepté s'il forme un fragment JSON entier.
  if (buffer.trim() !== "") yield buffer;
}
