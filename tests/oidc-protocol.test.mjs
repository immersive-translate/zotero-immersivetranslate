import test from "node:test";
import assert from "node:assert/strict";
import { sourceModule } from "./load-typescript.mjs";
const { ZoteroOidcProtocol } = await import(await sourceModule("protocol"));
const config = {
  environment: "test",
  issuer: "https://issuer.example/oidc",
  discoveryUrl: "https://issuer.example/oidc/.well-known/openid-configuration",
  clientId: "synthetic-client",
  callbackPath: "/Zotero-Desktop/.v1/Callback",
  apiBase: "https://api.example/zotero",
};
const json = (value) =>
  new Response(JSON.stringify(value), {
    headers: { "Content-Type": "application/json" },
  });
const key = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);
const wrongKey = await crypto.subtle.generateKey(
  {
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  },
  true,
  ["sign", "verify"],
);
const jwk = {
  ...(await crypto.subtle.exportKey("jwk", key.publicKey)),
  kid: "synthetic",
  alg: "RS256",
  use: "sig",
};
const membershipExpiry = "2099-06-01T12:30:45.1234567Z";
const userinfoCalls = (f) =>
  f.events.filter(
    (event) =>
      event.kind === "http" && new URL(event.url).pathname === "/userinfo",
  );
const readProfile = (tokens, signal) =>
  tokens.readProfile(tokens.accessToken, tokens.sub, signal);
async function signedClaims(claims, badSignature = false) {
  // This is a synthetic AS fixture, not a replacement for production SDK validation.
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const input = `${encode({ alg: "RS256", kid: "synthetic" })}.${encode(claims)}`;
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    badSignature ? wrongKey.privateKey : key.privateKey,
    new TextEncoder().encode(input),
  );
  return `${input}.${Buffer.from(signature).toString("base64url")}`;
}
function fixture(options = {}) {
  const events = [];
  let accept;
  let authorize;
  let openedResolve;
  const opened = new Promise((resolve) => {
    openedResolve = resolve;
  });
  const host = {
    async listen(callbackPath, callback) {
      assert.equal(callbackPath, config.callbackPath);
      accept = callback;
      events.push({ kind: "listen" });
      return {
        redirectUri: `http://127.0.0.1:54321${callbackPath}`,
        async close() {
          events.push({ kind: "close" });
        },
      };
    },
    openBrowser(url) {
      authorize = new URL(url);
      events.push({ kind: "browser", url: authorize });
      openedResolve();
      if (options.waitForCancel) return;
      const parameters = new URLSearchParams({
        state: authorize.searchParams.get("state"),
        code: "synthetic-code",
        iss: config.issuer,
      });
      if (options.callbacks) options.callbacks(accept, parameters);
      else assert.equal(accept(parameters), "received");
    },
  };
  const metadata = {
    issuer: config.issuer,
    authorization_endpoint: "https://issuer.example/authorize",
    token_endpoint: "https://issuer.example/token",
    userinfo_endpoint: "https://issuer.example/userinfo",
    revocation_endpoint: "https://issuer.example/revoke",
    jwks_uri: "https://issuer.example/jwks",
    id_token_signing_alg_values_supported: ["RS256"],
    response_types_supported: ["code"],
    subject_types_supported: ["public"],
    token_endpoint_auth_methods_supported: ["none"],
    ...options.metadata,
  };
  const transport = async (url, init) => {
    const path = new URL(url).pathname;
    const body = init.body ? new URLSearchParams(init.body) : undefined;
    events.push({ kind: "http", url, init, body });
    if (url === config.discoveryUrl) {
      if (options.discoveryUnavailable)
        throw new Error("fixture discovery offline");
      return json(metadata);
    }
    if (path === "/jwks") return json({ keys: [jwk] });
    if (path === "/oidc/membership") {
      if (options.membershipResponse) return options.membershipResponse(init);
      return json({
        sub: "account-A",
        membership: options.membership,
        future: true,
      });
    }
    if (path === "/userinfo") {
      if (options.userinfo) return options.userinfo(init);
      return json({
        sub: options.userinfoSub || "account-A",
        ...options.userinfoClaims,
      });
    }
    if (path === "/revoke") return new Response(null, { status: 200 });
    if (path === "/token") {
      const refreshing = body.get("grant_type") === "refresh_token";
      if (options.tokenResponse) return options.tokenResponse();
      if (options.lostTokenResponse)
        throw new Error("synthetic connection loss");
      const now = Math.floor(Date.now() / 1000);
      const claims = {
        iss: config.issuer,
        sub: "account-A",
        aud: config.clientId,
        iat: now,
        exp: now + 600,
        nonce: refreshing
          ? "original-nonce"
          : authorize.searchParams.get("nonce"),
        ...options.claims,
      };
      const result = {
        access_token: refreshing ? "synthetic-access-new" : "synthetic-access",
        token_type: "Bearer",
        expires_in: 600,
      };
      if (!refreshing || options.rotate)
        result.refresh_token = refreshing
          ? "rotated-synthetic-rt"
          : "synthetic-rt";
      if (!refreshing || !options.noRefreshIdToken)
        result.id_token = await signedClaims(claims, options.badSignature);
      return json(result);
    }
    assert.fail(`Unexpected synthetic endpoint: ${path}`);
  };
  return {
    protocol: new ZoteroOidcProtocol(
      host,
      { ...config, ...options.config },
      transport,
    ),
    events,
    opened,
    get authorize() {
      return authorize;
    },
  };
}
const credential = {
  v: 1,
  refreshToken: "synthetic-rt",
  nonce: "original-nonce",
};
const binding = {
  environment: config.environment,
  issuer: config.issuer,
  clientId: config.clientId,
  sub: "account-A",
};

test("real SDK login requests S256/nonce/state, then exchanges with public none and verifies JWS", async () => {
  const f = fixture({
    claims: {
      nickname: "  Example Nick  ",
      name: "Example Name",
      email: "example.person@example.com",
      picture: "https://images.example/avatar.png",
      phone_number: "synthetic-private-claim",
      membership: { tier: "max", expiresAt: membershipExpiry },
    },
  });
  const tokens = await f.protocol.login(new AbortController().signal);
  assert.equal(tokens.sub, "account-A");
  assert.equal(tokens.refreshToken, "synthetic-rt");
  assert.deepEqual(tokens.profile, {
    displayName: "Example Nick",
    maskedEmail: "e***@example.com",
    picture: "https://images.example/avatar.png",
  });
  assert.equal(
    JSON.stringify(tokens).includes("example.person@example.com"),
    false,
  );
  assert.equal(
    JSON.stringify(tokens).includes("synthetic-private-claim"),
    false,
  );
  const parameters = f.authorize.searchParams;
  assert.equal(parameters.get("response_type"), "code");
  assert.equal(parameters.get("code_challenge_method"), "S256");
  assert.equal(parameters.get("prompt"), null);
  assert.match(parameters.get("code_challenge"), /^[A-Za-z0-9_-]{43}$/);
  assert.ok(parameters.get("nonce"));
  assert.ok(parameters.get("state"));
  assert.equal(
    parameters.get("scope"),
    "openid offline_access account:read pdf-translate:submit pdf-translate:read",
  );
  assert.equal(parameters.get("audience"), "imt:api");
  assert.equal(
    parameters.get("redirect_uri"),
    "http://127.0.0.1:54321/Zotero-Desktop/.v1/Callback",
  );
  const exchange = f.events.find(
    (event) =>
      event.kind === "http" &&
      event.body?.get("grant_type") === "authorization_code",
  );
  assert.equal(exchange.body.get("client_id"), config.clientId);
  assert.equal(
    exchange.body.get("redirect_uri"),
    parameters.get("redirect_uri"),
  );
  assert.ok(exchange.body.get("code_verifier"));
  assert.equal(exchange.body.has("client_secret"), false);
  assert.equal(new Headers(exchange.init.headers).has("Authorization"), false);
  assert.ok(
    f.events.some(
      (event) =>
        event.kind === "http" && new URL(event.url).pathname === "/jwks",
    ),
  );
  assert.equal(userinfoCalls(f).length, 0);
  for (const event of f.events.filter((event) => event.kind === "http")) {
    assert.equal(event.init.credentials, "omit");
    assert.equal(event.init.redirect, "error");
  }
});

test("configured audiences are all sent in the authorization request", async () => {
  const f = fixture({
    config: { audience: ["imt:api", "example:other"] },
  });
  await f.protocol.login(new AbortController().signal);
  assert.equal(
    f.authorize.searchParams.get("audience"),
    "imt:api example:other",
  );
});

test("a supplied audience must contain the PDF audience as a distinct value", () => {
  for (const audience of [
    [],
    ["example:other"],
    ["imt:babeldoc-pdf"],
    ["imt:api", "imt:babeldoc-pdf"],
    ["imt:babeldoc-pdf", "imt:api"],
    ["imt:api", "invalid scope"],
    null,
  ]) {
    assert.throws(
      () => fixture({ config: { audience } }),
      /release_configuration_invalid/,
    );
  }
});

for (const [name, options] of [
  ["bad signature", { badSignature: true }],
  ["wrong issuer", { claims: { iss: "https://wrong.example" } }],
  ["wrong audience", { claims: { aud: "other-client" } }],
  ["wrong azp", { claims: { azp: "other-client" } }],
  ["wrong nonce", { claims: { nonce: "wrong-nonce" } }],
  ["expired ID token", { claims: { exp: Math.floor(Date.now() / 1000) - 60 } }],
]) {
  test(`SDK rejects ${name} and never returns a session`, async () => {
    const f = fixture(options);
    await assert.rejects(
      f.protocol.login(new AbortController().signal),
      /oauth_validation_failed/,
    );
    assert.ok(f.events.some((event) => event.kind === "close"));
    assert.equal(
      f.events.some(
        (event) =>
          event.kind === "http" && new URL(event.url).pathname === "/userinfo",
      ),
      false,
    );
  });
}

test("invalid callback state, issuer, or shape does not consume the valid transaction", async () => {
  const f = fixture({
    metadata: { authorization_response_iss_parameter_supported: true },
    callbacks(accept, parameters) {
      const wrongState = new URLSearchParams(parameters);
      wrongState.set("state", "wrong");
      assert.equal(accept(wrongState), "invalid");
      const wrongIssuer = new URLSearchParams(parameters);
      wrongIssuer.set("iss", "https://wrong.example");
      assert.equal(accept(wrongIssuer), "invalid");
      const incomplete = new URLSearchParams(parameters);
      incomplete.delete("code");
      assert.equal(accept(incomplete), "invalid");
      for (const stateOrIssuer of [
        { state: "wrong", iss: config.issuer },
        { state: parameters.get("state"), iss: "https://wrong.example" },
        { state: parameters.get("state") },
      ])
        assert.equal(
          accept(
            new URLSearchParams({ ...stateOrIssuer, error: "access_denied" }),
          ),
          "invalid",
        );
      for (const [code, error] of [
        ["discarded-code", "access_denied"],
        ["discarded-code", "server_error"],
        ["discarded-code", ""],
        ["", "access_denied"],
      ]) {
        const conflicting = new URLSearchParams(parameters);
        conflicting.set("code", code);
        conflicting.set("error", error);
        assert.equal(accept(conflicting), "invalid");
      }
      assert.equal(accept(parameters), "received");
      assert.equal(accept(parameters), "invalid");
    },
  });
  await f.protocol.login(new AbortController().signal);
  assert.deepEqual(
    f.events
      .filter((event) => event.body?.get("grant_type") === "authorization_code")
      .map((event) => event.body.get("code")),
    ["synthetic-code"],
  );
});

test("only trusted access_denied is denied; other trusted OAuth errors fail without exchanging a code", async () => {
  for (const [error, outcome, code] of [
    ["access_denied", "denied", "oauth_authorization_denied"],
    ["server_error", "failed", "oauth_validation_failed"],
  ]) {
    const f = fixture({
      callbacks(accept, parameters) {
        const denial = new URLSearchParams(parameters);
        denial.delete("code");
        denial.set("error", error);
        denial.set("error_description", "synthetic untrusted detail");
        assert.equal(accept(denial), outcome);
        assert.equal(accept(parameters), "invalid");
      },
    });
    await assert.rejects(f.protocol.login(new AbortController().signal), {
      message: code,
    });
    assert.equal(
      f.events.some(
        (event) => event.body?.get("grant_type") === "authorization_code",
      ),
      false,
    );
  }
});

test("cancel waits for the live listener to close", async () => {
  const f = fixture({ waitForCancel: true });
  const login = f.protocol.login(new AbortController().signal);
  const rejected = assert.rejects(login, /oauth_cancelled/);
  await f.opened;
  await f.protocol.cancel();
  await rejected;
  assert.ok(f.events.some((event) => event.kind === "close"));
});

test("trusted origin check rejects discovery endpoints before any code/credential is sent", async () => {
  const f = fixture({
    metadata: { token_endpoint: "https://foreign.example/token" },
  });
  await assert.rejects(
    f.protocol.login(new AbortController().signal),
    /oauth_endpoint_invalid/,
  );
  assert.deepEqual(
    f.events.filter((event) => event.kind === "http").map((event) => event.url),
    [config.discoveryUrl],
  );
  assert.equal(
    f.events.some((event) => event.kind === "browser"),
    false,
  );
});

test("missing or untrusted UserInfo leaves ID-token sessions usable, but cannot verify an ID-token-less refresh", async () => {
  const signal = new AbortController().signal;
  for (const [userinfoEndpoint, classification] of [
    [undefined, "oauth_endpoint_missing"],
    ["https://foreign.example/userinfo", "oauth_endpoint_invalid"],
  ]) {
    const options = {
      metadata: { userinfo_endpoint: userinfoEndpoint },
      claims: {
        nickname: "Verified Name",
        membership: { tier: "max", expiresAt: membershipExpiry },
      },
    };
    for (const restore of [false, true]) {
      const f = fixture(options);
      const tokens = await (restore
        ? f.protocol.refresh(binding, credential, signal)
        : f.protocol.login(signal));
      assert.equal(tokens.sub, binding.sub);
      assert.deepEqual(tokens.profile, { displayName: "Verified Name" });
      const requests = f.events.filter((event) => event.kind === "http");
      assert.ok(
        requests.some((event) => new URL(event.url).pathname === "/jwks"),
      );
      await assert.rejects(readProfile(tokens, signal), {
        message: classification,
      });
      assert.deepEqual(
        f.events.filter((event) => event.kind === "http"),
        requests,
      );
      assert.ok(
        requests.every(
          (event) =>
            new URL(event.url).origin === new URL(config.issuer).origin,
        ),
      );
    }
    const required = fixture({ ...options, noRefreshIdToken: true });
    await assert.rejects(
      required.protocol.refresh(binding, credential, signal),
      { message: classification },
    );
    const requests = required.events.filter((event) => event.kind === "http");
    assert.deepEqual(
      requests.map((event) => event.url),
      [config.discoveryUrl, "https://issuer.example/token"],
    );
    assert.ok(
      requests.every(
        (event) => !new Headers(event.init.headers).has("Authorization"),
      ),
    );
  }
});

test("refresh verifies same subject and protected original nonce, rotates or retains RT without a secret", async () => {
  const f = fixture({
    rotate: true,
    claims: {
      nickname: "a".repeat(129),
      name: "example.person@example.com",
      email: "example.person@invalid",
      picture: "https://user:password@images.example/avatar.png",
      membership: { tier: "max", expiresAt: membershipExpiry },
    },
  });
  const tokens = await f.protocol.refresh(
    binding,
    credential,
    new AbortController().signal,
  );
  assert.equal(tokens.sub, binding.sub);
  assert.equal(tokens.nonce, credential.nonce);
  assert.equal(tokens.refreshToken, "rotated-synthetic-rt");
  assert.deepEqual(tokens.profile, { displayName: "e***@example.com" });
  assert.equal(tokens.userInfoChecked, undefined);
  assert.equal(userinfoCalls(f).length, 0);
  const request = f.events.find(
    (event) => event.body?.get("grant_type") === "refresh_token",
  );
  assert.equal(request.body.get("client_id"), config.clientId);
  assert.equal(request.body.has("client_secret"), false);
  assert.equal(new Headers(request.init.headers).has("Authorization"), false);
  assert.equal(request.body.has("prompt"), false);
  assert.equal(f.authorize, undefined);
  const retain = fixture();
  assert.equal(
    (
      await retain.protocol.refresh(
        binding,
        credential,
        new AbortController().signal,
      )
    ).refreshToken,
    credential.refreshToken,
  );
  for (const claims of [
    { sub: "other-account" },
    { nonce: "wrong-original" },
  ]) {
    const bad = fixture({ claims });
    await assert.rejects(
      bad.protocol.refresh(binding, credential, new AbortController().signal),
      /oauth_subject_or_nonce_mismatch/,
    );
  }
  const unsigned = fixture({
    badSignature: true,
    claims: { nickname: "Untrusted" },
  });
  await assert.rejects(
    unsigned.protocol.refresh(
      binding,
      credential,
      new AbortController().signal,
    ),
    /oauth_validation_failed/,
  );
});

test("restore without an ID token requires checked UserInfo before it returns the tokens", async () => {
  const membership = { tier: "none", expiresAt: null };
  const f = fixture({
    noRefreshIdToken: true,
    userinfoClaims: {
      name: " UserInfo Name ",
      email: "private@example.com",
      picture: "http://images.example/avatar.png",
      membership,
    },
  });
  const tokens = await f.protocol.refresh(
    binding,
    credential,
    new AbortController().signal,
  );
  assert.deepEqual(tokens.profile, {
    displayName: "UserInfo Name",
    maskedEmail: "p***@example.com",
  });
  assert.equal(tokens.userInfoChecked, true);
  const [info] = userinfoCalls(f);
  assert.equal(userinfoCalls(f).length, 1);
  assert.equal(info.init.method, "GET");
  assert.equal(
    new Headers(info.init.headers).get("Authorization"),
    "Bearer synthetic-access-new",
  );
  const wrong = fixture({
    noRefreshIdToken: true,
    userinfoSub: "other-account",
  });
  await assert.rejects(
    wrong.protocol.refresh(binding, credential, new AbortController().signal),
    /oauth_validation_failed/,
  );
});

test("email and email-shaped names reveal one Unicode initial only for sufficiently long visible local parts", async () => {
  for (const [local, masked] of [
    ["a", "***"],
    ["ab", "***"],
    ["abc", "a***"],
    ["𐐀bc", "𐐀***"],
    ["a\u0301b", "***"],
    ["a\u200bb", "***"],
    ["👩‍💻b", "***"],
    ["🇨🇦b", "***"],
    ["a***", "***"],
    ["***", "•••"],
  ]) {
    const email = `${local}@example.com`;
    const f = fixture({
      noRefreshIdToken: true,
      userinfoClaims: { nickname: email, email },
    });
    const tokens = await f.protocol.refresh(
      binding,
      credential,
      new AbortController().signal,
    );
    const expected = `${masked}@example.com`;
    assert.deepEqual(tokens.profile, {
      displayName: expected,
      maskedEmail: expected,
    });
    assert.equal(JSON.stringify(tokens.profile).includes(email), false);
  }
});

test("required and optional UserInfo both check subject and verify signed claims", async () => {
  const membership = { tier: "pro", expiresAt: null };
  const signal = new AbortController().signal;
  for (const noRefreshIdToken of [false, true]) {
    for (const [sub, badSignature] of [
      [binding.sub, false],
      [binding.sub, true],
      ["other-account", false],
    ]) {
      // The SDK has no default signing algorithm for UserInfo; the issuer must advertise it.
      const f = fixture({
        noRefreshIdToken,
        metadata: { userinfo_signing_alg_values_supported: ["RS256"] },
        async userinfo() {
          const jwt = await signedClaims(
            {
              sub,
              iss: binding.issuer,
              aud: binding.clientId,
              nickname: "Signed Name",
              membership,
            },
            badSignature,
          );
          return new Response(jwt, {
            headers: { "Content-Type": "application/jwt" },
          });
        },
      });
      const refresh = f.protocol.refresh(binding, credential, signal);
      const profile = noRefreshIdToken
        ? refresh.then((tokens) => tokens.profile)
        : refresh.then((tokens) => readProfile(tokens, signal));
      if (badSignature || sub !== binding.sub)
        await assert.rejects(profile, /oauth_validation_failed/);
      else assert.deepEqual(await profile, { displayName: "Signed Name" });
      if (noRefreshIdToken) {
        assert.equal(
          f.events.some(
            (event) =>
              event.kind === "http" && new URL(event.url).pathname === "/jwks",
          ),
          sub === binding.sub,
        );
      }
    }
  }
});

test("login and cold restore reuse verified discovery for optional UserInfo without opening a browser or granting tokens again", async () => {
  const signal = new AbortController().signal;
  const picture = "https://images.example/profile.png";
  const membership = { tier: "max", expiresAt: membershipExpiry };
  for (const restore of [false, true]) {
    const f = fixture({
      claims: {
        nickname: "Existing Name",
        email: "existing@example.com",
        picture,
        membership: { tier: "none", expiresAt: null },
      },
      userinfoClaims: { nickname: "From UserInfo", membership },
    });
    const tokens = await (restore
      ? f.protocol.refresh(binding, credential, signal)
      : f.protocol.login(signal));
    assert.deepEqual(tokens.profile, {
      displayName: "Existing Name",
      maskedEmail: "e***@example.com",
      picture,
    });
    assert.equal(userinfoCalls(f).length, 0);
    const initialEvents = f.events.length;
    assert.deepEqual(await readProfile(tokens, signal), {
      displayName: "From UserInfo",
    });
    assert.deepEqual(
      f.events
        .slice(initialEvents)
        .map((event) => [event.kind, event.url, event.init?.method]),
      [["http", "https://issuer.example/userinfo", "GET"]],
    );
    assert.equal(
      new Headers(userinfoCalls(f)[0].init.headers).get("Authorization"),
      `Bearer ${restore ? "synthetic-access-new" : "synthetic-access"}`,
    );
  }
});

test("Membership accepts only explicit none or paid tiers with explicit null or future UTC expiry", async () => {
  const signal = new AbortController().signal;
  for (const [membership, expected] of [
    [
      { tier: "none", expiresAt: null },
      { tier: "none", expiresAt: null },
    ],
    [
      { tier: "pro", expiresAt: "2099-06-01T12:30:45Z" },
      { tier: "pro", expiresAt: "2099-06-01T12:30:45Z" },
    ],
    [
      { tier: "max", expiresAt: "2099-06-01T12:30:45.1Z" },
      { tier: "max", expiresAt: "2099-06-01T12:30:45.1Z" },
    ],
    [
      { tier: "pro", expiresAt: null },
      { tier: "pro", expiresAt: null },
    ],
    [
      { tier: "max", expiresAt: null },
      { tier: "max", expiresAt: null },
    ],
    [undefined, undefined],
    [null, undefined],
    [{ tier: "none" }, undefined],
    [{ tier: "none", expiresAt: membershipExpiry }, undefined],
    [{ tier: "free", expiresAt: null }, undefined],
    [{ tier: "pro" }, undefined],
    [{ tier: "max", expiresAt: "null" }, undefined],
    [{ tier: "max", expiresAt: "2000-06-01T12:30:45Z" }, undefined],
    [{ tier: "max", expiresAt: "2099-06-01T12:30:45+00:00" }, undefined],
    [{ tier: "max", expiresAt: "2099-06-01T24:00:00Z" }, undefined],
    [{ tier: "max", expiresAt: "2099-02-29T12:30:45Z" }, undefined],
    [{ tier: "max", expiresAt: "2099-06-01T12:30:45.12345678Z" }, undefined],
  ]) {
    const f = fixture({
      noRefreshIdToken: true,
      membership: membership && { ...membership, future: true },
    });
    const tokens = await f.protocol.refresh(binding, credential, signal);
    assert.equal(tokens.userInfoChecked, true);
    assert.deepEqual(
      await f.protocol.membership(tokens.accessToken, tokens.sub, signal),
      expected,
    );
    const request = f.events.at(-1);
    assert.equal(request.url, "https://api.example/oidc/membership");
    assert.equal(request.init.method, "GET");
    assert.equal(request.init.credentials, "omit");
    assert.equal(request.init.redirect, "error");
    assert.equal(request.init.referrerPolicy, "no-referrer");
    assert.equal(request.init.cache, "no-store");
    assert.deepEqual(
      [...new Headers(request.init.headers)],
      [["authorization", "Bearer synthetic-access-new"]],
    );
  }
});

test("invalid ID-token display claims do not prevent a later checked UserInfo read", async () => {
  const signal = new AbortController().signal;
  const f = fixture({
    claims: {
      nickname: 7,
      name: "Name\u202E",
      email: "a".repeat(255),
      picture: `https://images.example/${"a".repeat(2048)}`,
    },
    userinfoClaims: {
      nickname: " private@example.com ",
      email: "private@example.com",
      picture: "https://images.example/avatar?user=private%40example.com",
    },
  });
  const tokens = await f.protocol.login(signal);
  assert.equal(tokens.profile, undefined);
  assert.equal(
    f.events.some(
      (event) =>
        event.kind === "http" && new URL(event.url).pathname === "/userinfo",
    ),
    false,
  );
  assert.deepEqual(await readProfile(tokens, signal), {
    displayName: "p***@example.com",
    maskedEmail: "p***@example.com",
  });
  const info = f.events.find(
    (event) =>
      event.kind === "http" && new URL(event.url).pathname === "/userinfo",
  );
  assert.equal(
    new Headers(info.init.headers).get("Authorization"),
    "Bearer synthetic-access",
  );
  assert.equal(info.init.redirect, "error");
});

test("optional UserInfo distinguishes verified empty claims from failure without invalidating the grant", async () => {
  const signal = new AbortController().signal;
  const empty = fixture();
  assert.equal(
    await readProfile(
      await empty.protocol.refresh(binding, credential, signal),
      signal,
    ),
    undefined,
  );

  for (const options of [
    {
      userinfoSub: "other-account",
      userinfoClaims: {
        name: "Not this account",
        membership: { tier: "none", expiresAt: null },
      },
    },
    {
      userinfo() {
        return new Response(null, { status: 500 });
      },
    },
  ]) {
    const restore = fixture(options);
    const restored = await restore.protocol.refresh(
      binding,
      credential,
      signal,
    );
    assert.equal(restored.profile, undefined);
    assert.equal(userinfoCalls(restore).length, 0);
    await assert.rejects(
      readProfile(restored, signal),
      /oauth_validation_failed/,
    );
    assert.equal(restored.sub, binding.sub);
    assert.equal(userinfoCalls(restore).length, 1);
  }
});

test("the optional UserInfo deadline ends without altering authenticated tokens or waiting on late IO", async (t) => {
  const pending = Promise.withResolvers();
  const started = Promise.withResolvers();
  const f = fixture({
    async userinfo(init) {
      started.resolve(init.signal);
      return pending.promise;
    },
  });
  const parent = new AbortController();
  const tokens = await f.protocol.login(parent.signal);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const profile = assert.rejects(
    readProfile(tokens, parent.signal),
    /oauth_timeout/,
  );
  const signal = await started.promise;
  t.mock.timers.tick(2000);
  await profile;
  assert.equal(signal.aborted, true);
  assert.equal(parent.signal.aborted, false);
  assert.equal(tokens.sub, binding.sub);
  pending.resolve(json({ sub: binding.sub, nickname: "Too late" }));
});

test("unknown code response is not automatically retried; revocation is public none", async () => {
  const f = fixture({ lostTokenResponse: true });
  await assert.rejects(
    f.protocol.login(new AbortController().signal),
    /oauth_response_unknown/,
  );
  assert.deepEqual(
    f.events
      .filter((event) => event.body?.get("grant_type") === "authorization_code")
      .map((event) => event.body.get("code")),
    ["synthetic-code"],
  );
  const revoke = fixture();
  await revoke.protocol.revoke(
    credential.refreshToken,
    new AbortController().signal,
  );
  const request = revoke.events.find(
    (event) =>
      event.kind === "http" && new URL(event.url).pathname === "/revoke",
  );
  assert.equal(request.body.get("client_id"), config.clientId);
  assert.equal(request.body.get("token_type_hint"), "refresh_token");
  assert.equal(request.body.has("client_secret"), false);
  assert.equal(new Headers(request.init.headers).has("Authorization"), false);
});

test("host callback adapter rejects wrong method/path/Host and duplicate parameters without consuming the valid callback", async () => {
  const { OidcHostAdapter } = await import(await sourceModule("host-adapter"));
  const events = [];
  let handler;
  const server = {
    identity: {
      primaryPort: 54321,
      setPrimary(scheme, host, port) {
        events.push([scheme, host, port]);
      },
    },
    start(port) {
      events.push(["start", port]);
    },
    stop(callback) {
      events.push(["stop"]);
      callback();
    },
    registerPrefixHandler(prefix, callback) {
      assert.equal(prefix, "/");
      handler = callback;
    },
  };
  const previous = globalThis.oidcHostPlatform;
  const previousZotero = globalThis.Zotero;
  globalThis.Zotero = { locale: "en-US" };
  globalThis.oidcHostPlatform = { createServer: () => server };
  let listener;
  try {
    let consumed = false;
    listener = await OidcHostAdapter.prototype.listen.call(
      {},
      config.callbackPath,
      (parameters) => {
        events.push(["callback"]);
        if (consumed || parameters.get("state") !== "valid") return "invalid";
        consumed = true;
        return "received";
      },
    );
    const request = (overrides) => {
      const headers = {};
      let status, body;
      handler(
        {
          method: "GET",
          path: config.callbackPath,
          queryString: "state=valid&code=synthetic-code",
          httpVersion: "1.1",
          getHeader: () => "127.0.0.1:54321",
          ...overrides,
        },
        {
          setHeader(name, value) {
            headers[name] = value;
          },
          setStatusLine(version, code) {
            status = code;
          },
          write(value) {
            body = value;
          },
        },
      );
      assert.equal(headers["Cache-Control"], "no-store");
      assert.equal(headers["Referrer-Policy"], "no-referrer");
      assert.equal(body.includes("synthetic-code"), false);
      return status;
    };
    for (const bad of [
      { method: "POST" },
      { path: "/wrong" },
      { path: "/imt-zotero-oidc/callback" },
      { path: `${config.callbackPath}/` },
      { path: config.callbackPath.toLowerCase() },
      { path: "/Zotero-Desktop/.v1/%43allback" },
      { path: "/Zotero-Desktop//.v1/Callback" },
      { path: "/Zotero-Desktop/./.v1/Callback" },
      { getHeader: () => "localhost:54321" },
      { getHeader: () => "127.0.0.1:54322" },
      { queryString: "state=valid&code=synthetic-code&code=duplicate" },
    ])
      assert.equal(request(bad), 400);
    assert.deepEqual(
      events.filter((event) => event[0] === "callback"),
      [],
    );
    assert.equal(request({}), 200);
    assert.equal(request({}), 400);
    assert.deepEqual(events.slice(0, 2), [
      ["start", -1],
      ["http", "127.0.0.1", 54321],
    ]);
    assert.equal(
      listener.redirectUri,
      "http://127.0.0.1:54321/Zotero-Desktop/.v1/Callback",
    );
    await listener.close();
    await listener.close();
    assert.deepEqual(
      events.filter((event) => event[0] === "stop"),
      [["stop"]],
    );
  } finally {
    await listener?.close();
    if (previous === undefined) delete globalThis.oidcHostPlatform;
    else globalThis.oidcHostPlatform = previous;
    if (previousZotero === undefined) delete globalThis.Zotero;
    else globalThis.Zotero = previousZotero;
  }
});

test("refresh distinguishes discovery failure, verified transient refusal and unknown rotation", async () => {
  for (const [options, error, grants] of [
    [{ discoveryUnavailable: true }, /oauth_refresh_unavailable/, 0],
    [
      {
        tokenResponse: () =>
          Response.json({ error: "temporarily_unavailable" }, { status: 503 }),
      },
      /oauth_refresh_unavailable/,
      1,
    ],
    [
      {
        tokenResponse: () =>
          new Response("upstream unavailable", { status: 503 }),
      },
      /oauth_response_unknown/,
      1,
    ],
    [{ lostTokenResponse: true }, /oauth_response_unknown/, 1],
    [
      {
        tokenResponse: () =>
          Response.json({ error: "invalid_grant" }, { status: 400 }),
      },
      /oauth_invalid_grant/,
      1,
    ],
  ]) {
    const f = fixture(options);
    await assert.rejects(
      f.protocol.refresh(binding, credential, new AbortController().signal),
      error,
    );
    assert.equal(
      f.events.filter(
        (event) => event.body?.get("grant_type") === "refresh_token",
      ).length,
      grants,
    );
  }
});

for (const secondFails of [false, true]) {
  test(`refresh without ID token uses a fresh timeout on its sole UserInfo retry (${secondFails ? "failure" : "success"})`, async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const first = Promise.withResolvers();
    const second = Promise.withResolvers();
    let calls = 0;
    let pending = 0;
    const f = fixture({
      noRefreshIdToken: true,
      rotate: true,
      userinfo(init) {
        (++calls === 1 ? first : second).resolve(init.signal);
        if (calls === 2 && !secondFails) return json({ sub: binding.sub });
        return new Promise(() => {});
      },
    });
    const resumed = f.protocol.refresh(
      binding,
      credential,
      new AbortController().signal,
      () => pending++,
    );
    const result = secondFails
      ? assert.rejects(resumed, /oauth_timeout/)
      : resumed;
    const firstSignal = await first.promise;
    assert.equal(pending, 1);
    t.mock.timers.tick(2000);
    const secondSignal = await second.promise;
    assert.equal(firstSignal.aborted, true);
    assert.equal(secondSignal.aborted, false);
    assert.notEqual(firstSignal, secondSignal);
    if (secondFails) t.mock.timers.tick(2000);
    const tokens = await result;
    if (!secondFails) {
      assert.equal(tokens.refreshToken, "rotated-synthetic-rt");
      assert.ok(tokens.accessTokenExpiresAtMs > Date.now());
    }
    assert.equal(
      f.events.filter(
        (event) => event.body?.get("grant_type") === "refresh_token",
      ).length,
      1,
    );
    assert.equal(calls, 2);
  });
}

test("membership only treats the exact 401 guard as a refresh signal", async () => {
  const signal = new AbortController().signal;
  for (const [status, error] of [
    [401, "oidc_invalid_token"],
    [401, "other"],
    [403, "oidc_forbidden"],
    [503, "oidc_unavailable"],
    [503, "oidc_auth_disabled"],
  ]) {
    const f = fixture({
      membershipResponse: () => Response.json({ error }, { status }),
    });
    const response = f.protocol.membership(
      "fixture-access",
      binding.sub,
      signal,
    );
    if (error === "oidc_invalid_token")
      await assert.rejects(response, /membership_invalid_token/);
    else assert.equal(await response, undefined);
  }
  const otherSubject = fixture({
    membershipResponse: () =>
      json({ sub: "other", membership: { tier: "none", expiresAt: null } }),
  });
  assert.equal(
    await otherSubject.protocol.membership(
      "fixture-access",
      binding.sub,
      signal,
    ),
    undefined,
  );
  const malformed = fixture({
    membershipResponse: () => new Response("<html>"),
  });
  await assert.rejects(
    malformed.protocol.membership("fixture-access", binding.sub, signal),
    /oauth_validation_failed/,
  );
});
