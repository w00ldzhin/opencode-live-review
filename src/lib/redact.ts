// Secret detection and masking. Pure functions.
// Applied BEFORE anything is written to history (storage/RPC slices).

import { normalizePath, fileName } from "./paths.ts";

const SECRET_EXTS = new Set(["pem", "key", "p12", "pfx", "jks", "keystore", "pgp", "gpg", "p8", "p12"]);

const SECRET_BASE_PREFIXES = [
  "id_rsa",
  "id_dsa",
  "id_ecdsa",
  "id_ed25519",
  "credentials",
  "secrets",
  "wallet",
  "privatekey",
  "private_key",
  "secretkey",
  "secret_key",
  "apikey",
  "api_key",
];

const SECRET_BASE_NAMES = new Set([
  ".npmrc",
  ".netrc",
  ".htpasswd",
  ".git-credentials",
  ".pypirc",
  ".syncthing.key",
  "shadow",
  "master.key",
  "production.kdbx",
]);

/** Whether the path is secret (content must not be stored). */
export function isSecretPath(path: string): boolean {
  const norm = normalizePath(path);
  const base = fileName(norm).toLowerCase();
  if (SECRET_BASE_NAMES.has(base)) return true;
  // .env, .env.local, prod.env, etc.
  if (/(^|\.)env(\.[^./]+)?$/.test(base)) return true;
  const dot = base.lastIndexOf(".");
  if (dot > 0 && SECRET_EXTS.has(base.slice(dot + 1))) return true;
  for (const prefix of SECRET_BASE_PREFIXES) {
    if (base.startsWith(prefix)) return true;
  }
  return false;
}

// Order matters: block/long formats first, then assignments.
const REDACTIONS: Array<[RegExp, string]> = [
  // PEM private key blocks
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "[REDACTED:PEM]"],
  // JWT
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+)?/g, "[REDACTED:JWT]"],
  // Provider keys and VCS tokens
  [/\bsk-[A-Za-z0-9_-]{16,}/g, "[REDACTED:API_KEY]"],
  [/\bgh[pousr]_[A-Za-z0-9]{16,}/g, "[REDACTED:GITHUB_TOKEN]"],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, "[REDACTED:GITHUB_TOKEN]"],
  [/\bAKIA[0-9A-Z]{12,}/g, "[REDACTED:AWS_KEY]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, "[REDACTED:SLACK_TOKEN]"],
  [/\bAIza[0-9A-Za-z_-]{20,}/g, "[REDACTED:GOOGLE_KEY]"],
  // Bearer tokens
  [/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, "Bearer [REDACTED:TOKEN]"],
  // Secret assignments: api_key = "...", password=..., token: ...
  [
    /((?:api[_-]?key|apikey|auth[_-]?token|access[_-]?token|refresh[_-]?token|client[_-]?secret|secret[_-]?key|password|passwd|pwd|token|credential)["']?\s*[:=]\s*["']?)([^\s"',;}{)\]]{6,})/gi,
    "$1[REDACTED:SECRET]",
  ],
];

/** Mask typical secret formats in text. */
export function redactText(text: string): string {
  if (!text) return text;
  let out = text;
  for (const [re, replacement] of REDACTIONS) {
    out = out.replace(re, replacement);
  }
  return out;
}

const DEFAULT_MAX_BYTES = 8192;

/** Output length limit with a truncation marker. */
export function truncateOutput(text: string, maxBytes: number = DEFAULT_MAX_BYTES): { text: string; truncated: boolean } {
  if (typeof text !== "string" || text.length === 0) return { text: text ?? "", truncated: false };
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes <= maxBytes) return { text, truncated: false };
  // Cut by bytes, UTF-8 safe (Buffer.subarray cuts on boundaries).
  const cut = Buffer.from(text, "utf8").subarray(0, maxBytes).toString("utf8");
  return { text: `${cut}\n…[TRUNCATED ${bytes} bytes]`, truncated: true };
}