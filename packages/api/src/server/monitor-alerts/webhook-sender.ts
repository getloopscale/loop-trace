/**
 * The one network call of monitor alerts: a signed POST to a monitor's webhook.
 *
 * The URL is checked again before every send, against the hosts the monitor's workspace allows
 * now, since what a name resolves to, and what the workspace allows, can change after the
 * monitor was saved. The connection then goes only to an address that passes the same
 * check: the request's own DNS lookup is replaced by one that refuses a forbidden address, so
 * a name that answers with a public address to the check and a private one to the connection
 * (DNS rebinding) is still refused. Redirects are not followed; a 3xx is a failed try.
 */
import { lookup as dnsLookup, type LookupAddress } from "node:dns";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";

import {
  checkWebhookUrl,
  isRefusedAddress,
  signWebhook,
  webhookHost,
  type WebhookTargetPolicy,
} from "@looptrace/core/evaluation";

export const WEBHOOK_TIMEOUT_MS = 10_000;
const ERROR_MAX_CHARS = 300;

export interface WebhookSendResult {
  /** The response status, when the receiver answered. */
  status: number | null;
  /** Why the try failed before or without a response. Never holds the URL or the secret. */
  error: string | null;
}

/** Resolves every address of a name, as `checkWebhookUrl` wants. */
export async function resolveAll(host: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    dnsLookup(host, { all: true, verbatim: true }, (err, addresses: LookupAddress[]) => {
      if (err) reject(err);
      else resolve(addresses.map((a) => a.address));
    });
  });
}

/** A DNS lookup for the connection that refuses every forbidden address it is answered with. */
function guardedLookup(allowed: boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { ...options, all: true }, (err, addresses: LookupAddress[]) => {
      if (err) {
        callback(err, "", 0);
        return;
      }
      const usable = allowed ? addresses : addresses.filter((a) => !isRefusedAddress(a.address));
      if (usable.length === 0 || usable.length !== addresses.length) {
        const refused = Object.assign(new Error("webhook host resolved to a refused address"), {
          code: "EADDRREFUSED",
        });
        callback(refused, "", 0);
        return;
      }
      if (options.all) {
        (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, usable);
      } else {
        callback(null, usable[0]!.address, usable[0]!.family);
      }
    });
  };
}

function describeError(err: unknown): string {
  const code = (err as { code?: unknown }).code;
  const message = err instanceof Error ? err.message : String(err);
  const text = typeof code === "string" && !message.includes(code) ? `${code}: ${message}` : message;
  return text.slice(0, ERROR_MAX_CHARS);
}

/** What the network POST is given: the headers and body to send, and how long to wait. */
export interface WebhookPostRequest {
  headers: Record<string, string | number>;
  body: string;
  /** Whether the operator's allowlist names the host, so the connection may reach a refused address. */
  operatorAllowed: boolean;
  timeoutMs: number;
}

/** The network call itself, made only after the URL passed every check. Resolves; never rejects. */
export type WebhookPost = (url: URL, request: WebhookPostRequest) => Promise<WebhookSendResult>;

/**
 * POSTs over the network. The connection's own DNS lookup refuses every forbidden address unless
 * the operator named the host, so a name that answers the check with a public address and the
 * connection with a private one (DNS rebinding) is still refused. Redirects are not followed.
 */
export const postOverNetwork: WebhookPost = (url, request) => {
  const send = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise<WebhookSendResult>((resolve) => {
    const req = send(
      url,
      {
        method: "POST",
        headers: request.headers,
        lookup: guardedLookup(request.operatorAllowed),
        signal: AbortSignal.timeout(request.timeoutMs),
      },
      (res) => {
        // The body is not kept: a receiver's answer is not ours to store.
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode ?? null, error: null }));
        res.on("error", (err) => resolve({ status: res.statusCode ?? null, error: describeError(err) }));
      },
    );
    req.on("error", (err) => resolve({ status: null, error: describeError(err) }));
    req.end(request.body);
  });
};

/**
 * POSTs `body` to `url` with the Standard Webhooks headers, signed with `secret` at the current
 * time, once the URL passes `checkWebhookUrl` for the hosts its workspace allowed. Resolves with
 * the outcome; never rejects.
 */
export async function sendWebhook(
  target: { url: string; secret: string; workspaceHosts: readonly string[] },
  message: { id: string; body: string },
  policy: WebhookTargetPolicy,
  opts: { timeoutMs?: number; nowSeconds?: () => number; post?: WebhookPost } = {},
): Promise<WebhookSendResult> {
  const check = await checkWebhookUrl(target.url, policy, target.workspaceHosts);
  if (!check.ok) return { status: null, error: check.reason };

  const url = new URL(target.url);
  const timestamp = (opts.nowSeconds ?? (() => Math.floor(Date.now() / 1000)))();
  let signature: string;
  try {
    signature = signWebhook(target.secret, { id: message.id, timestamp, body: message.body });
  } catch (err) {
    return { status: null, error: describeError(err) };
  }
  return (opts.post ?? postOverNetwork)(url, {
    headers: {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(message.body),
      "user-agent": "looptrace-webhooks",
      "webhook-id": message.id,
      "webhook-timestamp": String(timestamp),
      "webhook-signature": signature,
    },
    body: message.body,
    operatorAllowed: policy.allowlist.includes(webhookHost(url)),
    timeoutMs: opts.timeoutMs ?? WEBHOOK_TIMEOUT_MS,
  });
}
