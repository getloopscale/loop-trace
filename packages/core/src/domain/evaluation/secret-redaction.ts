/**
 * Secret and personal-value redaction for text LoopTrace writes itself (#78).
 *
 * Ingestion stores span text as the SDK sent it (redaction is the SDK's job, see CONTRIBUTING.md),
 * so a stored trace may hold a token. Text the server derives from a trace and stores as new data,
 * such as a synthetic dataset item, goes through {@link redactSecrets} first: a generated case must
 * never copy a secret or an email address out of its seed.
 *
 * Pattern based, so it catches the shapes it knows (provider keys, bearer tokens, JWTs, private keys,
 * `password=` style assignments, credentials in a URL, email addresses) and nothing else. Total and
 * pure: it never throws and never reads anything but its argument.
 */

/** What a redacted value is replaced with. */
export const REDACTED = "[REDACTED]";

/** Values replaced whole. Order matters only where one pattern could cover part of another. */
const WHOLE_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\blooptrace_(?:live|test)_[A-Za-z0-9_-]{16,}/g,
  /\bwhsec_[A-Za-z0-9+/=]{16,}/g,
  /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
];

/** `Bearer <token>` and `Basic <credentials>`: the scheme stays, the credential goes. */
const AUTH_SCHEME = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/g;

/** `password=...`, `"api_key": "..."`, `token: ...`: the name stays, the value goes. */
const ASSIGNMENT =
  /\b((?:api[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|client[_-]?secret|secret|password|passwd|pwd|token)["']?\s*[:=]\s*["']?)[^\s"',;}]{6,}/gi;

/** `scheme://user:password@host`: the user and password go, the host stays. */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;

/** `text` with every secret and personal value it recognises replaced by {@link REDACTED}. */
export function redactSecrets(text: string): string {
  let out = text.replace(URL_CREDENTIALS, `$1${REDACTED}@`);
  for (const pattern of WHOLE_VALUE_PATTERNS) out = out.replace(pattern, REDACTED);
  out = out.replace(AUTH_SCHEME, `$1 ${REDACTED}`);
  out = out.replace(ASSIGNMENT, `$1${REDACTED}`);
  return out;
}
