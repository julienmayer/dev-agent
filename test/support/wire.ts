import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { onTestFinished } from "vitest";

export interface Exchange {
  path: string;
  body: Record<string, any>;
  headers: IncomingMessage["headers"];
}
export type Handler = (exchange: Exchange, response: ServerResponse) => void | Promise<void>;

/** Serveur HTTP local qui parle le protocole d'un fournisseur et garde les requêtes reçues. */
export async function serve(handler: Handler): Promise<{ url: string; exchanges: Exchange[] }> {
  const exchanges: Exchange[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const exchange = {
      body: JSON.parse(Buffer.concat(chunks).toString() || "{}") as Record<string, any>,
      headers: request.headers,
      path: request.url ?? "",
    };
    if (request.url === "/api/show") {
      return void response.end(
        JSON.stringify({ capabilities: ["tools"], model_info: { "x.context_length": 40_960 } }),
      );
    }
    exchanges.push(exchange);
    await handler(exchange, response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    server.close();
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, exchanges };
}

export interface WireReply {
  text?: string;
  calls?: { name: string; arguments: unknown }[];
}

let counter = 0;

/** Événements Responses, avec arguments fragmentés et appels entrelacés. */
export function responsesEvents({ text, calls = [] }: WireReply): Record<string, any>[] {
  const events: Record<string, any>[] = [];
  const output: Record<string, any>[] = [];
  if (text) {
    const item = {
      type: "message",
      id: `msg_${++counter}`,
      role: "assistant",
      status: "completed",
      content: [{ type: "output_text", text, annotations: [] }],
    };
    for (const delta of text.match(/.{1,5}/gs)!) {
      events.push({
        type: "response.output_text.delta",
        item_id: item.id,
        output_index: 0,
        content_index: 0,
        delta,
      });
    }
    events.push({ type: "response.output_item.done", output_index: 0, item });
    output.push(item);
  }
  const items = calls.map((call) => {
    counter++;
    return {
      type: "function_call",
      id: `fc_${counter}`,
      call_id: `call_${counter}`,
      name: call.name,
      arguments: JSON.stringify(call.arguments),
      status: "completed",
    };
  });
  const pieces = items.map((item) => item.arguments.match(/.{1,7}/gs) ?? []);
  for (let i = 0; i < Math.max(0, ...pieces.map((p) => p.length)); i++) {
    items.forEach((item, n) => {
      if (pieces[n]![i]) {
        events.push({
          type: "response.function_call_arguments.delta",
          item_id: item.id,
          output_index: output.length + n,
          delta: pieces[n]![i],
        });
      }
    });
  }
  items.toReversed().forEach((item) =>
    events.push({
      type: "response.output_item.done",
      output_index: output.length + items.indexOf(item),
      item,
    }),
  );
  events.push({
    type: "response.completed",
    response: {
      id: `resp_${++counter}`,
      status: "completed",
      output: [...output, ...items],
      usage: {
        input_tokens: 100,
        input_tokens_details: { cached_tokens: 40 },
        output_tokens: 10,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 110,
      },
    },
  });
  return events;
}

export function sendEvents(response: ServerResponse, events: readonly Record<string, any>[]): void {
  response.setHeader("content-type", "text/event-stream");
  for (const event of events) response.write(`event: ${event["type"]}\ndata: ${JSON.stringify(event)}\n\n`);
  response.end();
}

export function ollamaChunks({ text = "", calls = [] }: WireReply): Record<string, any>[] {
  return [
    ...(text.match(/.{1,5}/gs) ?? []).map((content) => ({
      message: { role: "assistant", content },
      done: false,
    })),
    ...calls.map((call) => ({
      message: { role: "assistant", content: "", tool_calls: [{ function: call }] },
      done: false,
    })),
    {
      message: { role: "assistant", content: "" },
      done: true,
      done_reason: "stop",
      prompt_eval_count: 100,
      prompt_eval_cached_count: 40,
      eval_count: 10,
      eval_duration: 5e6,
    },
  ];
}

/** Envoie des lignes NDJSON coupées à des positions arbitraires. */
export async function sendLines(response: ServerResponse, chunks: readonly unknown[]): Promise<void> {
  const text = chunks.map((chunk) => JSON.stringify(chunk)).join("\n");
  for (let i = 0; i < text.length; i += 37) {
    response.write(text.slice(i, i + 37));
    await new Promise((resolve) => setImmediate(resolve));
  }
  response.end();
}
