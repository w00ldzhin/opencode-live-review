import { test } from "node:test";
import assert from "node:assert/strict";
import { isSecretPath, redactText, truncateOutput } from "../src/lib/redact.ts";

test("isSecretPath: typical secret files", () => {
  const secrets = [
    ".env",
    ".env.local",
    ".env.production",
    "config/.env",
    "config/prod.env",
    "server.pem",
    "private.key",
    "cert.p12",
    "store.pfx",
    "id_rsa",
    "id_ed25519",
    "credentials.json",
    "credentials.yaml",
    "secrets.yaml",
    ".npmrc",
    ".netrc",
    "wallet.json",
    "keystore.jks",
    ".htpasswd",
    ".git-credentials",
  ];
  for (const p of secrets) {
    assert.equal(isSecretPath(p), true, `ожидался секрет: ${p}`);
  }
});

test("isSecretPath: normal files are not secret", () => {
  const normal = [
    "src/app.ts",
    "package.json",
    "README.md",
    "test/diff.test.ts",
    "docs/secret-handling.md",
    "src/keywords.ts",
    "environment.ts",
    "src/development.ts",
    "src/database/index.ts",
    "LICENSE",
    ".gitignore",
  ];
  for (const p of normal) {
    assert.equal(isSecretPath(p), false, `ложное срабатывание: ${p}`);
  }
});

test("isSecretPath: case-insensitivity and separators", () => {
  assert.equal(isSecretPath(".ENV"), true);
  assert.equal(isSecretPath("config\\prod.env"), true);
  assert.equal(isSecretPath("C:/proj/.env.backup"), true);
});

test("redactText: API keys of popular providers", () => {
  // Fake Slack token assembled from parts so GitHub push protection does
  // not flag it as a real secret; the redactor still receives the full
  // token at runtime and must mask it.
  const fakeSlack = "xoxb-" + "123456789012-123456789012-abcdefghijklmnopqrstuvwx";
  const input = [
    "key=sk-ant-api03-abc123def456ghi789jkl0000000000000000000000000000",
    "ghp_16C7e42F292c6912E7710c838347Ae178B4a",
    "gho_16C7e42F292c6912E7710c838347Ae178B4a",
    "github_pat_11ABCDEFG0abc123def456ghi789jkl0000000000000000000000",
    "AKIAIOSFODNN7EXAMPLE",
    fakeSlack,
  ].join("\n");
  const out = redactText(input);
  assert.ok(!out.includes("sk-ant-api03-abc123"), "sk- не замаскирован");
  assert.ok(!out.includes("ghp_16C7e42F"), "ghp_ не замаскирован");
  assert.ok(!out.includes("gho_16C7e42F"), "gho_ не замаскирован");
  assert.ok(!out.includes("github_pat_11ABC"), "github_pat_ не замаскирован");
  assert.ok(!out.includes("AKIAIOSFODNN7EXAMPLE"), "AKIA не замаскирован");
  assert.ok(!out.includes("abcdefghijklmnopqrstuvwx"), "xoxb не замаскирован");
  assert.ok(out.includes("[REDACTED"), "маски нет");
});

test("redactText: Bearer tokens and assignments", () => {
  const input = [
    "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
    "api_key = \"supersecretvalue123\"",
    "password=hunter2",
    "token: abcdef123456",
  ].join("\n");
  const out = redactText(input);
  assert.ok(!out.includes("eyJhbGciOiJIUzI1NiIs"), "JWT не замаскирован");
  assert.ok(!out.includes("supersecretvalue123"), "api_key не замаскирован");
  assert.ok(!out.includes("hunter2"), "password не замаскирован");
  assert.ok(out.includes("[REDACTED"), "маски нет");
});

test("redactText: PEM blocks", () => {
  const input = "-----BEGIN OPENSSH PRIVATE KEY-----\nabcdef\n-----END OPENSSH PRIVATE KEY-----";
  const out = redactText(input);
  assert.ok(!out.includes("abcdef"), "PEM-содержимое не удалено");
  assert.ok(out.includes("[REDACTED"), "маски нет");
});

test("redactText: normal code is unchanged", () => {
  const code = "const x = 1;\nfunction foo() { return x + 2; }\n// комментарий";
  assert.equal(redactText(code), code);
});

test("redactText: paths and normal words are not masked", () => {
  const text = "changed src/lib/diff.ts and test/redact.test.ts";
  assert.equal(redactText(text), text);
});

test("truncateOutput: length limit with a marker", () => {
  const long = "x".repeat(10000);
  const { text, truncated } = truncateOutput(long, 1000);
  assert.equal(truncated, true);
  assert.ok(text.length <= 1200);
  const short = truncateOutput("abc", 1000);
  assert.equal(short.truncated, false);
  assert.equal(short.text, "abc");
});