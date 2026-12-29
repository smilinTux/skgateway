import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const SCRIPT = join(resolve(dirname(fileURLToPath(import.meta.url)), ".."), "sync-codex-auth.sh");

function credential(name, expiresInSeconds = 86400) {
  const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
  const jwt = `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.${name}`;
  return JSON.stringify({ tokens: { access_token: jwt, refresh_token: `refresh-${name}` } });
}

function fixture(source, installed, httpCode = "200") {
  const home = mkdtempSync(join(tmpdir(), "codex-auth-live-"));
  const bin = join(home, "bin");
  const secrets = join(home, "secrets");
  for (const dir of [bin, secrets, join(home, ".codex")]) mkdirSync(dir);
  const calls = join(home, "calls.log");
  const stub = (name, body) => {
    writeFileSync(join(bin, name), `#!/usr/bin/env bash\necho "${name} $*" >> "${calls}"\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub("systemctl", "exit 0");
  stub("curl", `printf ${httpCode}`);
  const dest = join(secrets, "codex-auth.json");
  writeFileSync(join(home, ".codex", "auth.json"), source);
  writeFileSync(dest, installed);
  const result = spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    env: { HOME: home, PATH: `${bin}:${process.env.PATH}`, CODEX_AUTH_SRC_HOST: "local", CODEX_AUTH_DEST: dest },
  });
  return { result, dest, secrets, calls: existsSync(calls) ? readFileSync(calls, "utf8") : "" };
}

test("a new credential is installed and probed without touching the gateway service", () => {
  const next = credential("new");
  const { result, dest, secrets, calls } = fixture(next, credential("old"));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(dest, "utf8"), next);
  assert.equal(statSync(dest).mode & 0o777, 0o600);
  assert.doesNotMatch(calls, /systemctl/);
  assert.match(calls, /x-sk-probe: synthetic/);
  const files = readdirSync(secrets);
  assert.equal(files.filter((f) => f.includes(".bak-")).length, 1);
  assert.equal(files.filter((f) => f.includes(".new.")).length, 0);
  assert.doesNotMatch(result.stdout + result.stderr + calls, /refresh-new/);
});

test("an unchanged credential makes no backup and no request", () => {
  const same = credential("same");
  const { result, secrets, calls } = fixture(same, same);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(calls, "");
  assert.deepEqual(readdirSync(secrets), ["codex-auth.json"]);
});

test("an expired source never replaces the installed credential", () => {
  const old = credential("old");
  const { result, dest, calls } = fixture(credential("new", -60), old);
  assert.notEqual(result.status, 0);
  assert.equal(readFileSync(dest, "utf8"), old);
  assert.equal(calls, "");
});

test("a gateway that rejects the new credential fails the run loudly", () => {
  const { result } = fixture(credential("new"), credential("old"), "401");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /HTTP 401/);
});
