import OpenAI from "openai";
import type {
  Response,
  ResponseInputItem,
  ResponseOutputItem,
  ResponseStreamEvent,
  ResponseUsage,
} from "openai/resources/responses/responses";
import { errorMessage } from "../errors.ts";
import type { AssistantMessage, Message, ToolCall } from "../types.ts";
import {
  ModelError,
  type GenerateRequest,
  type Generation,
  type ModelAdapter,
  type ModelInfo,
  type ModelUsage,
  type Pricing,
} from "./adapter.ts";
import { parseArguments } from "./arguments.ts";
import { requireLoopback } from "./loopback.ts";

export interface OpenAIOptions {
  /** `local` : serveur compatible (vLLM, llama.cpp, LM Studio…), limité à la boucle locale. */
  provider?: "openai" | "local";
  model: string;
  apiKey: string;
  baseURL?: string;
  pricing: Pricing;
}

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

/** Adaptateur du protocole Responses, en flux et sans stockage côté fournisseur. */
export class OpenAIModel implements ModelAdapter {
  private readonly client: OpenAI;
  private readonly options: OpenAIOptions;
  /**
   * Éléments natifs opaques (raisonnement chiffré) à renvoyer avec leurs appels,
   * indexés par premier `call_id`. En mémoire seulement : ils n'entrent ni dans
   * l'historique portable ni dans l'état durable, et la reprise s'en passe.
   */
  private readonly nativeItems = new Map<string, ResponseOutputItem[]>();

  constructor(options: OpenAIOptions) {
    this.options = options;
    if (options.provider === "local") requireLoopback(options.baseURL ?? DEFAULT_BASE_URL);
    this.client = new OpenAI({
      apiKey: options.apiKey,
      baseURL: options.baseURL ?? DEFAULT_BASE_URL,
      maxRetries: 0, // le moteur est seul responsable des relances
      logLevel: "off",
      fetchOptions: { redirect: "error" }, // l'accord ne vaut que pour la destination annoncée
    });
  }

  async describe(): Promise<ModelInfo> {
    const { provider = "openai", model } = this.options;
    return {
      id: `${provider}:${model}`,
      location: provider === "local" ? "local" : "remote",
      endpoint: this.options.baseURL ?? DEFAULT_BASE_URL,
      contextTokens: null,
      pricing: this.options.pricing,
    };
  }

  async generate(request: GenerateRequest): Promise<Generation> {
    let started = false;
    try {
      const stream = await this.client.responses.create(
        {
          model: this.options.model,
          input: this.toInput(request.messages),
          tools: request.tools.map((tool) => ({
            type: "function",
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            strict: false,
          })),
          max_output_tokens: request.maxOutputTokens,
          ...(this.options.provider !== "local" && { include: ["reasoning.encrypted_content" as const] }),
          store: false,
          stream: true,
        },
        { signal: request.signal },
      );
      started = true;
      return await this.consume(stream, request);
    } catch (error) {
      throw toModelError(error, request.signal, started);
    }
  }

  private async consume(
    stream: AsyncIterable<ResponseStreamEvent>,
    { onText }: GenerateRequest,
  ): Promise<Generation> {
    // `item_id` et `output_index` assemblent les fragments ; seul `call_id` corrèle ensuite le résultat.
    const fragments = new Map<string, string>();
    const items = new Map<number, ResponseOutputItem>();
    for await (const event of stream) {
      switch (event.type) {
        case "response.output_text.delta":
          onText(event.delta);
          break;
        case "response.function_call_arguments.delta":
          fragments.set(event.item_id, (fragments.get(event.item_id) ?? "") + event.delta);
          break;
        case "response.output_item.done":
          assertAssembled(event.item, fragments);
          items.set(event.output_index, event.item);
          break;
        case "response.completed":
          return this.finish("complete", event.response, ordered(items));
        case "response.incomplete":
          return this.finish(stopReason(event.response), event.response, ordered(items));
        case "response.failed":
          throw responseFailure(event.response);
        case "error":
          throw new ModelError(event.code ?? "stream_error", event.message, {
            retryable: true,
            usageUnknown: true,
          });
      }
    }
    throw new ModelError("stream_interrupted", "le flux s'est arrêté sans événement terminal", {
      retryable: true,
      usageUnknown: true,
    });
  }

  private finish(finish: Generation["finish"], response: Response, items: ResponseOutputItem[]): Generation {
    const calls = finish === "complete" ? items.filter((item) => item.type === "function_call") : [];
    if (calls[0]) this.nativeItems.set(calls[0].call_id, items);
    return {
      finish,
      text: textOf(items),
      toolCalls: calls.map((call) => ({
        id: call.call_id,
        name: call.name,
        arguments: parseArguments(call.arguments),
      })),
      usage: response.usage ? toUsage(response.usage) : null,
      remoteId: response.id,
      timings: null,
    };
  }

  private toInput(messages: readonly Message[]): ResponseInputItem[] {
    return messages.flatMap((message): ResponseInputItem[] => {
      switch (message.role) {
        case "system":
          return [{ role: "developer", content: message.content }];
        case "user":
          return [{ role: "user", content: message.content }];
        case "tool":
          return [{ type: "function_call_output", call_id: message.toolCallId, output: message.content }];
        case "assistant":
          return this.nativeTurn(message) ?? portableTurn(message);
      }
    });
  }

  private nativeTurn({ toolCalls }: AssistantMessage): ResponseInputItem[] | undefined {
    return toolCalls && (this.nativeItems.get(toolCalls[0].id) as ResponseInputItem[] | undefined);
  }
}

const ordered = (items: ReadonlyMap<number, ResponseOutputItem>): ResponseOutputItem[] =>
  [...items].sort(([a], [b]) => a - b).map(([, item]) => item);

function stopReason({ incomplete_details: details }: Response): "filtered" | "length" {
  return details?.reason === "content_filter" ? "filtered" : "length";
}

const textOf = (items: readonly ResponseOutputItem[]): string =>
  items
    .flatMap((item) => (item.type === "message" ? item.content : []))
    .map((part) => (part.type === "output_text" ? part.text : part.refusal))
    .join("");

function portableTurn({
  content,
  toolCalls = [],
}: {
  content?: string;
  toolCalls?: readonly ToolCall[];
}): ResponseInputItem[] {
  const text: ResponseInputItem[] = content ? [{ role: "assistant", content }] : [];
  const calls = toolCalls.map(({ id, name, arguments: args }): ResponseInputItem => ({
    type: "function_call",
    call_id: id,
    name,
    arguments: typeof args === "string" ? args : JSON.stringify(args),
  }));
  return [...text, ...calls];
}

function responseFailure({ error }: Response): ModelError {
  const retryable = error?.code === "server_error" || error?.code === "rate_limit_exceeded";
  return new ModelError(error?.code ?? "response_failed", error?.message ?? "réponse en échec", {
    retryable,
    usageUnknown: true,
  });
}

/** Les fragments reçus doivent reconstituer exactement les arguments annoncés comme complets. */
function assertAssembled(item: ResponseOutputItem, fragments: ReadonlyMap<string, string>): void {
  if (item.type !== "function_call" || item.id === undefined) return;
  const assembled = fragments.get(item.id);
  if (assembled !== undefined && assembled !== item.arguments) {
    throw new ModelError("stream_corrupted", "arguments d'appel incohérents dans le flux", {
      retryable: true,
      usageUnknown: true,
    });
  }
}

function toUsage(usage: ResponseUsage): ModelUsage {
  return {
    input: usage.input_tokens,
    cachedInput: usage.input_tokens_details?.cached_tokens ?? 0,
    output: usage.output_tokens,
  };
}

function toModelError(error: unknown, signal: AbortSignal, started: boolean): ModelError {
  if (error instanceof ModelError) return error;
  if (signal.aborted) {
    return new ModelError("cancelled", "génération interrompue", {
      retryable: false,
      usageUnknown: true,
      cause: error,
    });
  }
  if (error instanceof OpenAI.APIConnectionError) {
    return new ModelError("connection", "connexion au fournisseur impossible ou interrompue", {
      retryable: true,
      usageUnknown: true,
      cause: error,
    });
  }
  if (error instanceof OpenAI.APIError && typeof error.status === "number") {
    return httpFailure(error, error.status);
  }
  return new ModelError("stream_interrupted", errorMessage(error), {
    retryable: started,
    usageUnknown: started,
    cause: error,
  });
}

const RETRYABLE_STATUS = new Set([408, 409, 429]);

function httpFailure(error: InstanceType<typeof OpenAI.APIError>, status: number): ModelError {
  const retryable = error.code !== "insufficient_quota" && (RETRYABLE_STATUS.has(status) || status >= 500);
  const retryAfter = Number(error.headers?.get("retry-after"));
  return new ModelError(String(error.code ?? `http_${status}`), error.message, {
    retryable,
    usageUnknown: false,
    ...(retryAfter > 0 && { retryAfterMs: retryAfter * 1000 }),
    cause: error,
  });
}
