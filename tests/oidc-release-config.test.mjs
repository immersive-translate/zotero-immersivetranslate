import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

// Shape copied from the Admin's nonsecret native configuration export contract.
const exported = {
  audience: ["imt:zotero-pdf"],
  client_id: "fixture-native-client",
  discovery_url: "https://test-auth.funstory.ai/oidc/.well-known/openid-configuration",
  grant_types: ["authorization_code", "refresh_token"],
  redirect_uris: ["http://127.0.0.1/imt-zotero/callback"],
  response_types: ["code"],
  scope: "openid offline_access account:read babeldoc:use",
  token_endpoint_auth_method: "none",
};

import { sourceModule } from "./load-typescript.mjs";

test("build configuration consumes the bare native export and preserves the registered callback path", async () => {
  const source = await readFile(new URL("../zotero-plugin.config.ts", import.meta.url), "utf8");
  const input = source
    .replace('import { defineConfig } from "zotero-plugin-scaffold";', 'const defineConfig = value => value;')
    .replace('"./src/modules/oidc/release-issuers"', JSON.stringify(await sourceModule("release-issuers")))
    .replace('import pkg from "./package.json";', 'const pkg = { config: {}, version: "1", author: "", description: "", homepage: "" };');
  const output = ts.transpileModule(input, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText;
  const keys = ["NODE_ENV", "ZOTERO_OIDC_ISSUER", "ZOTERO_OIDC_EXPORT_JSON"];
  const previous = keys.map(key => process.env[key]);
  let sequence = 0;
  async function load(data, environment = "development", issuer = "https://auth.funstory.ai/oidc") {
    process.env.NODE_ENV = environment;
    process.env.ZOTERO_OIDC_ISSUER = issuer;
    process.env.ZOTERO_OIDC_EXPORT_JSON = JSON.stringify(data);
    const code = `${output}\n// case ${sequence++}`;
    const module = await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
    return JSON.parse(module.default.build.esbuildOptions[0].define.__OIDC_RELEASE__);
  }
  try {
    assert.deepEqual(await load(exported), {
      environment: "test", issuer: "https://test-auth.funstory.ai/oidc",
      discoveryUrl: exported.discovery_url, clientId: exported.client_id,
      callbackPath: "/imt-zotero/callback",
    });
    const production = { ...exported, discovery_url: "https://auth.funstory.ai/oidc/.well-known/openid-configuration" };
    assert.equal((await load(production, "production")).environment, "production");
    for (const callbackPath of ["/imt-zotero-oidc/callback", "/Zotero-Desktop/.v1/Callback~/"]) {
      assert.equal((await load({ ...exported, redirect_uris: [`http://127.0.0.1${callbackPath}`] })).callbackPath, callbackPath);
    }
    for (const redirectUris of [
      "http://127.0.0.1/callback",
      [],
      [null],
      [...exported.redirect_uris, "http://127.0.0.1/other"],
      [...exported.redirect_uris, ...exported.redirect_uris],
      ["http://127.0.0.1"],
      ["http://127.0.0.1/"],
      ["https://127.0.0.1/callback"],
      ["http://localhost/callback"],
      ["http://127.0.0.2/callback"],
      ["http://127.1/callback"],
      ["http://2130706433/callback"],
      ["http://[::1]/callback"],
      ["HTTP://127.0.0.1/callback"],
      ["http://127.0.0.1:80/callback"],
      ["http://127.0.0.1:/callback"],
      ["http://127.0.0.1:54321/callback"],
      ["http://user:pass@127.0.0.1/callback"],
      ["http://@127.0.0.1/callback"],
      ["http://127.0.0.1/callback?"],
      ["http://127.0.0.1/callback?x=1"],
      ["http://127.0.0.1/callback#"],
      ["http://127.0.0.1/callback#fragment"],
      [" http://127.0.0.1/callback"],
      ["http://127.0.0.1/callback "],
      ["http://127.0.0.1/call\tback"],
      ["http://127.0.0.1/callback\n"],
      ["http://127.0.0.1/call\u0000back"],
      ["http://127.0.0.1/call\u00a0back"],
      ["http://127.0.0.1/call\uFEFFback"],
      ["http://127.0.0.1/call%62ack"],
      ["http://127.0.0.1/%2e/callback"],
      ["http://127.0.0.1/path\\callback"],
      ["http://127.0.0.1/*"],
      ["http://127.0.0.1//callback"],
      ["http://127.0.0.1/path//callback"],
      ["http://127.0.0.1/./callback"],
      ["http://127.0.0.1/path/../callback"],
      ["http://127.0.0.1/path/."],
      ["http://127.0.0.1/path/.."],
      ['http://127.0.0.1/call"back'],
      ["http://127.0.0.1/call|back"],
      ["http://127.0.0.1/[callback]"],
      ["http://127.0.0.1/回调"],
    ]) await assert.rejects(load({ ...exported, redirect_uris: redirectUris }), /one canonical IPv4 loopback redirect URI/);
    for (const invalid of [
      Object.fromEntries(Object.entries(exported).filter(([key]) => key !== "scope")),
      { Code: 0, Data: exported },
      { ...exported, client_secret: "not-a-secret-fixture" },
      { ...exported, client_id: "" },
      { ...exported, scope: "openid" },
      { ...exported, grant_types: ["authorization_code"] },
      { ...exported, response_types: ["token"] },
      { ...exported, token_endpoint_auth_method: "client_secret_basic" },
      { ...exported, audience: ["other"] },
      { ...exported, discovery_url: "http://test-auth.funstory.ai/oidc/.well-known/openid-configuration" },
      { ...exported, discovery_url: "https://other.example/oidc/.well-known/openid-configuration" },
    ]) await assert.rejects(load(invalid));
    await assert.rejects(load(production, "production", "http://production.example/oidc"));
    await assert.rejects(load(exported, "production"));
    await assert.rejects(load(exported, "production", "https://test-auth.funstory.ai/oidc"), /production OIDC issuer/);
  } finally {
    keys.forEach((key, index) => previous[index] === undefined ? delete process.env[key] : process.env[key] = previous[index]);
  }
});
