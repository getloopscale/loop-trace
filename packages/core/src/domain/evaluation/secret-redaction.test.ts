import { describe, expect, it } from "vitest";

import { REDACTED, redactSecrets } from "./secret-redaction.js";

describe("redactSecrets", () => {
  it.each([
    ["a bearer token", "call it with Authorization: Bearer abcDEF123456789xyz please", "abcDEF123456789xyz"],
    ["a GitHub token", "use ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789 to push", "ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789"],
    ["a fine-grained GitHub token", "github_pat_11ABCDEFG0123456789_abcdefghijklmnop", "github_pat_11ABCDEFG0123456789_abcdefghijklmnop"],
    ["a provider API key", "OPENAI key sk-proj-AbCdEf0123456789AbCdEf01", "sk-proj-AbCdEf0123456789AbCdEf01"],
    ["an AWS access key id", "aws id AKIAIOSFODNN7EXAMPLE here", "AKIAIOSFODNN7EXAMPLE"],
    ["a Slack token", "slack xoxb-123456789012-abcdefABCDEF", "xoxb-123456789012-abcdefABCDEF"],
    ["a JWT", "jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N"],
    ["a LoopTrace key", "key looptrace_live_abcdefghijklmnopqrstuvwxyz012345", "looptrace_live_abcdefghijklmnopqrstuvwxyz012345"],
    ["a password assignment", "set password=hunter2hunter2 and go", "hunter2hunter2"],
    ["an api_key in JSON", '{"api_key": "q8w7e6r5t4y3u2i1"}', "q8w7e6r5t4y3u2i1"],
    ["credentials in a URL", "clone https://alice:s3cretpass@example.com/repo.git", "s3cretpass"],
    ["an email address", "mail jane.doe@example.com about it", "jane.doe@example.com"],
  ])("removes %s", (_name, text, secret) => {
    const out = redactSecrets(text);
    expect(out).not.toContain(secret);
    expect(out).toContain(REDACTED);
  });

  it("removes a private key block whole", () => {
    const key = "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA0\nabc\n-----END RSA PRIVATE KEY-----";
    const out = redactSecrets(`here ${key} there`);
    expect(out).toBe(`here ${REDACTED} there`);
  });

  it("keeps the name of an assigned secret, so the text still reads", () => {
    expect(redactSecrets("token: abcdef123456")).toBe(`token: ${REDACTED}`);
  });

  it("leaves text without a secret as it was", () => {
    const text = "Book a flight from Lisbon to Porto on Friday, two adults, window seats.";
    expect(redactSecrets(text)).toBe(text);
  });

  it("redacts every occurrence, not only the first", () => {
    const out = redactSecrets("ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa and ghp_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    expect(out).toBe(`${REDACTED} and ${REDACTED}`);
  });
});
