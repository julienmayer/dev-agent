import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { once } from "node:events";
import { isIP } from "node:net";
import { AgentError } from "../errors.ts";
import { filteredLookup, forbidden, type AddressFilter } from "./address.ts";
import { htmlToText } from "./page.ts";

const MAX_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 20_000;
const MAX_REDIRECTS = 5;
const READABLE = /^(text\/|application\/(.*\+)?(json|xml|javascript))/i;

export function parseWebUrl(input: string): URL {
  const url = URL.canParse(input) ? new URL(input) : undefined;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new AgentError("invalid_url", `adresse web attendue, sans identifiants : ${input}`);
  }
  return url;
}

/** Lit une page publique. Une redirection vers un autre site est signalée, jamais suivie. */
export async function fetchPage(start: URL, isAllowed: AddressFilter, signal: AbortSignal): Promise<string> {
  let url = start;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const response = await get(url, isAllowed, AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]));
    const { location } = response.headers;
    if (!isRedirect(response) || !location) return readPage(url, response);
    response.destroy();
    const next = parseWebUrl(new URL(location, url).href);
    if (next.origin !== url.origin) {
      throw new AgentError(
        "redirected",
        `la page renvoie vers un autre site, à demander séparément : ${next}`,
      );
    }
    url = next;
  }
  throw new AgentError("too_many_redirects", `trop de redirections depuis ${start}`);
}

async function get(url: URL, isAllowed: AddressFilter, signal: AbortSignal): Promise<IncomingMessage> {
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) && !isAllowed(host)) throw forbidden(host);
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  const headers = { "user-agent": "devagent", accept: "text/html,text/*,application/json" };
  const request = send(url, { headers, lookup: filteredLookup(isAllowed), signal });
  request.end();
  const [response] = (await once(request, "response")) as [IncomingMessage];
  return response;
}

const isRedirect = ({ statusCode = 0 }: IncomingMessage): boolean => statusCode >= 300 && statusCode < 400;

async function readPage(url: URL, response: IncomingMessage): Promise<string> {
  const { statusCode = 0, headers } = response;
  const type = headers["content-type"] ?? "text/plain";
  if (statusCode >= 400 || !READABLE.test(type)) {
    response.destroy();
    const reason = statusCode >= 400 ? `le site répond ${statusCode}` : `contenu non textuel (${type})`;
    throw new AgentError("unreadable_page", `${reason} : ${url}`);
  }
  const text = decode(await readBody(response), type);
  return /html/i.test(type) ? htmlToText(text) : text;
}

async function readBody(response: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    chunks.push(chunk);
    size += chunk.length;
    if (size >= MAX_BYTES) break;
  }
  return Buffer.concat(chunks).subarray(0, MAX_BYTES);
}

function decode(body: Buffer, type: string): string {
  const charset = /charset="?([\w-]+)/i.exec(type)?.[1] ?? "utf-8";
  try {
    return new TextDecoder(charset).decode(body);
  } catch {
    return body.toString("utf8"); // encodage annoncé inconnu
  }
}
