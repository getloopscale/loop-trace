import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  MAX_DELIVERY_ATTEMPTS,
  checkWebhookUrl,
  evaluateRateWindow,
  generateWebhookSecret,
  isRefusedAddress,
  parseWebhookAllowlist,
  parseWebhookSecret,
  retryDelayMs,
  signWebhook,
  verifyWebhookSignature,
} from "./monitor-webhook.js";

describe("webhook secret", () => {
  it("generates a whsec_ secret of 32 random bytes", () => {
    const secret = generateWebhookSecret();
    expect(secret).toMatch(/^whsec_/);
    expect(parseWebhookSecret(secret)?.length).toBe(32);
    expect(generateWebhookSecret()).not.toBe(secret);
  });

  it("refuses a secret without the prefix, or shorter than 24 bytes", () => {
    expect(parseWebhookSecret("plain-text")).toBeNull();
    expect(parseWebhookSecret(`whsec_${Buffer.alloc(16).toString("base64")}`)).toBeNull();
    expect(parseWebhookSecret(`whsec_${Buffer.alloc(24, 1).toString("base64")}`)?.length).toBe(24);
  });
});

describe("Standard Webhooks signature", () => {
  const secret = `whsec_${Buffer.alloc(32, 7).toString("base64")}`;
  const message = { id: "msg_1", timestamp: 1_700_000_000, body: '{"a":1}' };

  it("signs id.timestamp.body with HMAC-SHA256 keyed by the decoded secret", () => {
    const expected = createHmac("sha256", Buffer.alloc(32, 7))
      .update(`msg_1.1700000000.{"a":1}`)
      .digest("base64");
    expect(signWebhook(secret, message)).toBe(`v1,${expected}`);
  });

  it("verifies its own signature inside the tolerance and refuses a tampered body or a stale timestamp", () => {
    const signature = signWebhook(secret, message);
    const at = (nowSeconds: number, body = message.body) =>
      verifyWebhookSignature(secret, { ...message, body, signature }, { nowSeconds });
    expect(at(1_700_000_010)).toBe(true);
    expect(at(1_700_000_010, '{"a":2}')).toBe(false);
    expect(at(1_700_000_000 + 301)).toBe(false);
  });

  it("accepts any of several space-separated signatures", () => {
    const good = signWebhook(secret, message);
    const header = `v1,${Buffer.alloc(32).toString("base64")} ${good}`;
    expect(
      verifyWebhookSignature(secret, { ...message, signature: header }, { nowSeconds: message.timestamp }),
    ).toBe(true);
  });
});

describe("retryDelayMs", () => {
  it("doubles from the base up to the cap", () => {
    const fixed = { baseMs: 1_000, capMs: 10_000, random: () => 0.5 };
    expect(retryDelayMs(1, fixed)).toBe(1_000);
    expect(retryDelayMs(2, fixed)).toBe(2_000);
    expect(retryDelayMs(3, fixed)).toBe(4_000);
    expect(retryDelayMs(10, fixed)).toBe(10_000);
  });

  it("spreads retries by up to a fifth either way", () => {
    const opts = { baseMs: 1_000, capMs: 10_000 };
    expect(retryDelayMs(1, { ...opts, random: () => 0 })).toBe(800);
    expect(retryDelayMs(1, { ...opts, random: () => 0.999999 })).toBeLessThanOrEqual(1_200);
  });

  it("bounds the attempts", () => {
    expect(MAX_DELIVERY_ATTEMPTS).toBeGreaterThan(1);
  });
});

describe("evaluateRateWindow", () => {
  it("does not breach before the window holds N traces", () => {
    expect(evaluateRateWindow({ evaluated: 3, breaching: 3, windowSize: 4, rateThreshold: 0.5 })).toEqual({
      breached: false,
      rate: null,
    });
  });

  it("breaches when the rate reaches the threshold", () => {
    expect(evaluateRateWindow({ evaluated: 4, breaching: 1, windowSize: 4, rateThreshold: 0.5 })).toEqual({
      breached: false,
      rate: 0.25,
    });
    expect(evaluateRateWindow({ evaluated: 4, breaching: 2, windowSize: 4, rateThreshold: 0.5 })).toEqual({
      breached: true,
      rate: 0.5,
    });
  });
});

describe("isRefusedAddress", () => {
  it.each([
    "127.0.0.1",
    "10.1.2.3",
    "172.16.0.1",
    "192.168.1.1",
    "169.254.169.254",
    "100.64.0.1",
    "0.0.0.0",
    "::1",
    "::",
    "fe80::1",
    "fd00:ec2::254",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "224.0.0.1",
  ])("refuses %s", (ip) => {
    expect(isRefusedAddress(ip)).toBe(true);
  });

  it.each(["8.8.8.8", "1.1.1.1", "2606:4700:4700::1111"])("allows %s", (ip) => {
    expect(isRefusedAddress(ip)).toBe(false);
  });
});

describe("checkWebhookUrl", () => {
  const resolve = async (host: string) =>
    ({ "hooks.example.com": ["93.184.215.14"], "evil.example.com": ["93.184.215.14", "10.0.0.5"] })[host] ?? [];

  it("accepts an https URL that resolves to public addresses", async () => {
    expect(await checkWebhookUrl("https://hooks.example.com/x", { allowlist: [], resolve })).toEqual({ ok: true });
  });

  it("refuses a name when any of its addresses is private", async () => {
    const res = await checkWebhookUrl("https://evil.example.com/x", { allowlist: [], resolve });
    expect(res.ok).toBe(false);
  });

  it("refuses plain http, credentials in the URL, other schemes and names that do not resolve", async () => {
    for (const url of [
      "http://hooks.example.com/x",
      "https://user:pw@hooks.example.com/x",
      "ftp://hooks.example.com/x",
      "https://nowhere.example.com/x",
      "not a url",
    ]) {
      expect((await checkWebhookUrl(url, { allowlist: [], resolve })).ok).toBe(false);
    }
  });

  it("lets the allowlist name a private host, over http too", async () => {
    expect(await checkWebhookUrl("http://127.0.0.1:9000/hook", { allowlist: ["127.0.0.1"], resolve })).toEqual({
      ok: true,
    });
    expect((await checkWebhookUrl("http://127.0.0.1:9000/hook", { allowlist: [], resolve })).ok).toBe(false);
  });

  it("parses the allowlist from a comma separated value", () => {
    expect(parseWebhookAllowlist(" Hooks.Internal ,127.0.0.1,, ")).toEqual(["hooks.internal", "127.0.0.1"]);
    expect(parseWebhookAllowlist(undefined)).toEqual([]);
  });
});
