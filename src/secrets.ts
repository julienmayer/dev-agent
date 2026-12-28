/** Exclusion des fichiers sensibles et expurgation des textes. Heuristique : voir docs/modele-de-menace.md. */

const SECRET_NAMES = [
  /^\.env(\..+)?$/i,
  /^\.(npmrc|netrc|pypirc|pgpass|htpasswd|git-credentials|dockercfg)$/i,
  /^_netrc$/i,
  /^id_(rsa|dsa|ecdsa|ed25519)(\..*)?$/i,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg)$/i,
  /^(credentials|secrets?)(\.(json|ya?ml|toml|ini|txt|env))?$/i,
  /^service[-_]?account.*\.json$/i,
  /\.tfstate(\.backup)?$/i,
];
const SECRET_DIRECTORIES = new Set([".ssh", ".aws", ".gnupg", ".azure", ".kube", ".docker"]);
const ALLOWED_NAMES = /^\.env\.(example|sample|template|dist)$/i;

export function isSecretPath(path: string): boolean {
  const parts = path.split("/");
  const name = parts.pop() ?? "";
  if (parts.some((part) => SECRET_DIRECTORIES.has(part.toLowerCase()))) return true;
  return !ALLOWED_NAMES.test(name) && SECRET_NAMES.some((pattern) => pattern.test(name));
}

export const REDACTED = "[SECRET EXPURGÉ]";

const SECRET_VALUES: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  /\bsk-[A-Za-z0-9_-]{20,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
];
const URL_PASSWORD = /\b([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)[^\s@/]+@/gi;
/** `nom_sensible = "valeur littérale"` : on garde le nom, on retire la valeur. */
const ASSIGNMENT =
  /((?:api[_-]?key|secret|token|passw(?:or)?d|access[_-]?key|client[_-]?secret)["']?\s*[:=]\s*["'])([^"'\s]{12,})(["'])/gi;

export function redact(text: string): string {
  let out = text;
  for (const pattern of SECRET_VALUES) out = out.replace(pattern, REDACTED);
  out = out.replace(URL_PASSWORD, `$1${REDACTED}@`);
  return out.replace(ASSIGNMENT, `$1${REDACTED}$3`);
}

export function redactJson<T>(value: T): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((item) => redactJson(item)) as T;
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactJson(v)])) as T;
  }
  return value;
}
