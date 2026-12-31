/**
 * Webhook delivery of monitor breaches: the pure pieces.
 *
 * The message format follows Standard Webhooks (https://www.standardwebhooks.com): headers
 * `webhook-id`, `webhook-timestamp` and `webhook-signature`, where the signature is
 * `v1,<base64 HMAC-SHA256>` over `<id>.<timestamp>.<body>` keyed by the base64 secret that
 * follows `whsec_`. A receiver can verify it with any Standard Webhooks library, or with
 * {@link verifyWebhookSignature}. `webhook-id` is the delivery's id and stays the same across
 * retries, so a receiver deduplicates on it.
 *
 * The SSRF rules live here too, so the check made when a monitor is saved and the one made
 * before every send are the same function.
 *
 * A webhook reaches only a host its workspace allowed (`/v1/webhook-hosts`) or one the operator
 * named in `LOOPTRACE_WEBHOOK_ALLOWED_HOSTS`. A workspace may allow only a public host
 * ({@link checkWebhookHost}), and allowing it never lifts the address checks: the host is
 * resolved and checked again on every save and every send. Only the operator's list does that.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { BlockList, isIP } from "node:net";

export const WEBHOOK_SECRET_PREFIX = "whsec_";
const SECRET_MIN_BYTES = 24;
const SECRET_MAX_BYTES = 64;
const SECRET_BYTES = 32;

/** Severities a monitor may carry. Reported in the payload; nothing else reads them. */
export const MONITOR_SEVERITIES = ["info", "warning", "critical"] as const;
export type MonitorSeverity = (typeof MONITOR_SEVERITIES)[number];

/** How many times a delivery is tried before it is recorded as `failed`. */
export const MAX_DELIVERY_ATTEMPTS = 8;
export const RETRY_BASE_MS = 30_000;
export const RETRY_CAP_MS = 3_600_000;

/** How far a receiver's clock may be from the sender's (the Standard Webhooks default). */
export const SIGNATURE_TOLERANCE_SECONDS = 300;

/** A new secret: `whsec_` and 32 random bytes in base64. */
export function generateWebhookSecret(): string {
  return WEBHOOK_SECRET_PREFIX + randomBytes(SECRET_BYTES).toString("base64");
}

/** The key bytes of a `whsec_` secret, or null when it is not one (wrong prefix, not base64, 24 to 64 bytes). */
export function parseWebhookSecret(secret: string): Buffer | null {
  if (!secret.startsWith(WEBHOOK_SECRET_PREFIX)) return null;
  const encoded = secret.slice(WEBHOOK_SECRET_PREFIX.length);
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) return null;
  const key = Buffer.from(encoded, "base64");
  if (key.length < SECRET_MIN_BYTES || key.length > SECRET_MAX_BYTES) return null;
  return key;
}

export interface WebhookMessage {
  id: string;
  /** Unix seconds. */
  timestamp: number;
  body: string;
}

function hmac(key: Buffer, message: WebhookMessage): Buffer {
  return createHmac("sha256", key).update(`${message.id}.${message.timestamp}.${message.body}`).digest();
}

/** The `webhook-signature` header value for `message`. Throws on a secret that is not a `whsec_` secret. */
export function signWebhook(secret: string, message: WebhookMessage): string {
  const key = parseWebhookSecret(secret);
  if (key === null) throw new Error("webhook secret is not a whsec_ secret of 24 to 64 bytes");
  return `v1,${hmac(key, message).toString("base64")}`;
}

/**
 * Whether `signature` (a `webhook-signature` header, which may hold several space-separated
 * signatures) signs `message` with `secret`, and its timestamp is within the tolerance of now.
 */
export function verifyWebhookSignature(
  secret: string,
  message: WebhookMessage & { signature: string },
  opts: { nowSeconds?: number; toleranceSeconds?: number } = {},
): boolean {
  const key = parseWebhookSecret(secret);
  if (key === null) return false;
  const now = opts.nowSeconds ?? Math.floor(Date.now() / 1000);
  const tolerance = opts.toleranceSeconds ?? SIGNATURE_TOLERANCE_SECONDS;
  if (!Number.isFinite(message.timestamp) || Math.abs(now - message.timestamp) > tolerance) return false;
  const expected = hmac(key, message);
  return message.signature.split(" ").some((part) => {
    const [version, value] = part.split(",", 2);
    if (version !== "v1" || value === undefined) return false;
    const given = Buffer.from(value, "base64");
    return given.length === expected.length && timingSafeEqual(given, expected);
  });
}

/**
 * The wait before the next try after `attempt` tries: the base doubled per try, capped, and
 * spread by up to a fifth either way so receivers that failed together are not retried together.
 */
export function retryDelayMs(
  attempt: number,
  opts: { baseMs?: number; capMs?: number; random?: () => number } = {},
): number {
  const base = opts.baseMs ?? RETRY_BASE_MS;
  const cap = opts.capMs ?? RETRY_CAP_MS;
  const exponential = Math.min(cap, base * 2 ** Math.max(0, attempt - 1));
  const spread = 0.8 + 0.4 * (opts.random ?? Math.random)();
  return Math.round(Math.min(cap, exponential * spread));
}

/**
 * A rate monitor over the last `windowSize` evaluated traces. No rate exists until the window
 * holds that many traces, so a monitor never breaches on the first few traces it sees. It
 * breaches when the share of breaching traces reaches `rateThreshold`.
 */
export function evaluateRateWindow(input: {
  evaluated: number;
  breaching: number;
  windowSize: number;
  rateThreshold: number;
}): { breached: boolean; rate: number | null } {
  if (input.evaluated < input.windowSize || input.windowSize <= 0) return { breached: false, rate: null };
  const rate = input.breaching / input.evaluated;
  return { breached: rate >= input.rateThreshold, rate };
}

/** Addresses no webhook may reach unless its host is on the allowlist. */
const REFUSED = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8], // this network
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // carrier-grade NAT
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, holds the cloud metadata address 169.254.169.254
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // documentation
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // documentation
  ["203.0.113.0", 24], // documentation
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, and broadcast
] as const) {
  REFUSED.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128], // unspecified
  ["::1", 128], // loopback
  ["64:ff9b::", 96], // NAT64, which reaches IPv4 addresses
  ["100::", 64], // discard
  ["2001::", 32], // Teredo
  ["2001:db8::", 32], // documentation
  ["2002::", 16], // 6to4, which embeds an IPv4 address
  ["fc00::", 7], // unique local, holds the AWS IPv6 metadata address fd00:ec2::254
  ["fe80::", 10], // link-local
  ["ff00::", 8], // multicast
] as const) {
  REFUSED.addSubnet(network, prefix, "ipv6");
}

const MAPPED_V4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i;
const MAPPED_V4_HEX = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i;

/** Whether `ip` is an address a webhook must not reach. Anything that is not an IP literal is refused. */
export function isRefusedAddress(ip: string): boolean {
  const family = isIP(ip);
  if (family === 4) return REFUSED.check(ip, "ipv4");
  if (family !== 6) return true;
  // An IPv4-mapped IPv6 address reaches the IPv4 address it carries.
  const dotted = MAPPED_V4.exec(ip);
  if (dotted) return isRefusedAddress(dotted[1]!);
  const hex = MAPPED_V4_HEX.exec(ip);
  if (hex) {
    const high = parseInt(hex[1]!, 16);
    const low = parseInt(hex[2]!, 16);
    return isRefusedAddress(`${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`);
  }
  if (/^::ffff:/i.test(ip)) return true;
  return REFUSED.check(ip, "ipv6");
}

/** `LOOPTRACE_WEBHOOK_ALLOWED_HOSTS`: host names or IP literals, comma separated, compared lowercase. */
export function parseWebhookAllowlist(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter((h) => h !== "");
}

export interface WebhookTargetPolicy {
  /** The operator's hosts: a webhook may reach them whatever they resolve to, over http too. */
  allowlist: readonly string[];
  /** Every address a host name resolves to. */
  resolve: (host: string) => Promise<string[]>;
}

export type WebhookUrlCheck = { ok: true } | { ok: false; reason: string };

/** How many webhook hosts one workspace may allow. */
export const MAX_WEBHOOK_HOSTS = 100;

const REFUSED_ADDRESS_REASON = "resolves to a private, loopback, link-local or metadata address";

/** The URL's host as compared against the allowlists and resolved: lowercase, IPv6 without brackets. */
export function webhookHost(url: URL): string {
  return url.hostname.toLowerCase().replace(/^\[(.*)\]$/, "$1");
}

/** The addresses `host` reaches: itself when it is an IP literal, else what it resolves to (none on error). */
async function addressesOf(host: string, resolve: WebhookTargetPolicy["resolve"]): Promise<string[]> {
  if (isIP(host) !== 0) return [host];
  try {
    return await resolve(host);
  } catch {
    return [];
  }
}

/** A DNS name of letters, digits and hyphens: labels of 1 to 63, none starting or ending with a hyphen. */
const HOST_NAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/;

export type WebhookHostCheck = { ok: true; host: string } | { ok: false; reason: string };

/**
 * Whether a workspace may allow `raw` as a webhook host, and the host as it is stored. It must be
 * a bare host name or IP literal (no scheme, port, path or wildcard) that reaches only public
 * addresses: an address that is refused, or a name that resolves to nothing or to any refused
 * address, is refused, whatever the operator's allowlist says.
 */
export async function checkWebhookHost(
  raw: string,
  resolve: WebhookTargetPolicy["resolve"],
): Promise<WebhookHostCheck> {
  const host = raw.trim().toLowerCase().replace(/^\[(.*)\]$/, "$1");
  if (isIP(host) === 0 && !HOST_NAME.test(host)) {
    return { ok: false, reason: "host must be a host name or an IP address, with no scheme, port or path" };
  }
  const addresses = await addressesOf(host, resolve);
  if (addresses.length === 0) return { ok: false, reason: "host does not resolve" };
  if (addresses.some(isRefusedAddress)) return { ok: false, reason: `host is or ${REFUSED_ADDRESS_REASON}` };
  return { ok: true, host };
}

/**
 * Whether a webhook may be sent to `raw` for a workspace that allowed `workspaceHosts`. Refused:
 * anything but http and https, credentials in the URL, a host neither the operator nor the
 * workspace allowed, plain http to a host the operator did not name, and a host that resolves to
 * nothing or to any refused address. A host on the operator's allowlist is accepted as it is.
 */
export async function checkWebhookUrl(
  raw: string,
  policy: WebhookTargetPolicy,
  workspaceHosts: readonly string[],
): Promise<WebhookUrlCheck> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, reason: "webhookUrl is not a URL" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, reason: "webhookUrl must use https" };
  }
  if (url.username !== "" || url.password !== "") {
    return { ok: false, reason: "webhookUrl must not carry credentials" };
  }
  const host = webhookHost(url);
  if (policy.allowlist.includes(host)) return { ok: true };
  if (!workspaceHosts.includes(host)) {
    return {
      ok: false,
      reason: "webhookUrl host is not allowed for this workspace; allow it with POST /v1/webhook-hosts",
    };
  }
  const addresses = await addressesOf(host, policy.resolve);
  if (addresses.length === 0) return { ok: false, reason: "webhookUrl host does not resolve" };
  if (addresses.some(isRefusedAddress)) {
    return { ok: false, reason: `webhookUrl ${REFUSED_ADDRESS_REASON}` };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "webhookUrl must use https unless LOOPTRACE_WEBHOOK_ALLOWED_HOSTS names its host" };
  }
  return { ok: true };
}
