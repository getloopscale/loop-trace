import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  MAX_DELIVERY_ATTEMPTS,
  checkWebhookHost,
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
  const policy = { allowlist: [], resolve };
  /** Hosts the workspace allowed: every name these tests send to. */
  const allowed = ["hooks.example.com", "evil.example.com", "nowhere.example.com"];

  it("accepts an https URL whose host the workspace allowed and that resolves to public addresses", async () => {
    expect(await checkWebhookUrl("https://hooks.example.com/x", policy, allowed)).toEqual({ ok: true });
  });

  it("refuses a public host the workspace did not allow", async () => {
    const res = await checkWebhookUrl("https://hooks.example.com/x", policy, ["other.example.com"]);
    expect(res.ok).toBe(false);
    expect(res.ok === false && res.reason).toMatch(/not allowed/);
  });

  it("refuses a host the workspace allowed when it resolves to a private address", async () => {
    const res = await checkWebhookUrl("https://evil.example.com/x", policy, allowed);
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
      expect((await checkWebhookUrl(url, policy, allowed)).ok).toBe(false);
    }
  });

  it("lets the operator allowlist name a private host, over http too, with no workspace list", async () => {
    expect(await checkWebhookUrl("http://127.0.0.1:9000/hook", { allowlist: ["127.0.0.1"], resolve }, [])).toEqual({
      ok: true,
    });
    expect((await checkWebhookUrl("http://127.0.0.1:9000/hook", policy, ["127.0.0.1"])).ok).toBe(false);
  });

  it("parses the allowlist from a comma separated value", () => {
    expect(parseWebhookAllowlist(" Hooks.Internal ,127.0.0.1,, ")).toEqual(["hooks.internal", "127.0.0.1"]);
    expect(parseWebhookAllowlist(undefined)).toEqual([]);
  });
});

describe("checkWebhookHost", () => {
  const resolve = async (host: string) =>
    ({
      "hooks.example.test": ["93.184.215.14", "2606:4700:4700::1111"],
      "metadata.attacker.test": ["169.254.169.254"],
      "mixed.attacker.test": ["93.184.215.14", "10.0.0.5"],
      "localhost": ["127.0.0.1", "::1"],
    })[host] ?? [];

  it("accepts a public name and returns it lowercase", async () => {
    expect(await checkWebhookHost("Hooks.Example.TEST", resolve)).toEqual({ ok: true, host: "hooks.example.test" });
  });

  it("accepts a public IP literal, IPv6 with or without brackets", async () => {
    expect(await checkWebhookHost("8.8.8.8", resolve)).toEqual({ ok: true, host: "8.8.8.8" });
    expect(await checkWebhookHost("[2606:4700:4700::1111]", resolve)).toEqual({
      ok: true,
      host: "2606:4700:4700::1111",
    });
  });

  it.each(["127.0.0.1", "10.0.0.5", "169.254.169.254", "::1", "[fd00:ec2::254]", "::ffff:127.0.0.1"])(
    "refuses the address %s",
    async (host) => {
      expect((await checkWebhookHost(host, resolve)).ok).toBe(false);
    },
  );

  it.each(["metadata.attacker.test", "mixed.attacker.test", "localhost"])(
    "refuses %s, a name that resolves to a refused address",
    async (host) => {
      const res = await checkWebhookHost(host, resolve);
      expect(res.ok).toBe(false);
      expect(res.ok === false && res.reason).toMatch(/private, loopback, link-local or metadata/);
    },
  );

  it("refuses a name that does not resolve", async () => {
    expect((await checkWebhookHost("nowhere.example.test", resolve)).ok).toBe(false);
  });

  it("refuses a name whose resolution throws", async () => {
    const failing = async (): Promise<string[]> => {
      throw new Error("ENOTFOUND");
    };
    expect((await checkWebhookHost("hooks.example.test", failing)).ok).toBe(false);
  });

  it.each([
    "",
    "https://hooks.example.test",
    "hooks.example.test:443",
    "hooks.example.test/path",
    "user@hooks.example.test",
    "*.example.test",
    "hooks..example.test",
    "-hooks.example.test",
    "a".repeat(64) + ".example.test",
  ])("refuses %j, which is not a bare host name", async (host) => {
    const res = await checkWebhookHost(host, resolve);
    expect(res.ok).toBe(false);
  });
});
