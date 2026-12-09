import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { sourceModule } from "./load-typescript.mjs";

const { OidcHostAdapter } = await import(await sourceModule("host-adapter"));
const path = "/Zotero-Desktop/.v1/Callback";
const port = 54321;
const host = `127.0.0.1:${port}`;

async function listen(t, locale, accept) {
  let handler;
  let listener;
  const events = [];
  const server = {
    identity: {
      primaryPort: port,
      setPrimary(...args) {
        events.push(["primary", ...args]);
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
  const previousPlatform = Object.getOwnPropertyDescriptor(
    globalThis,
    "oidcHostPlatform",
  );
  const previousZotero = Object.getOwnPropertyDescriptor(globalThis, "Zotero");
  t.after(async () => {
    try {
      await listener?.close();
    } finally {
      if (previousPlatform)
        Object.defineProperty(globalThis, "oidcHostPlatform", previousPlatform);
      else delete globalThis.oidcHostPlatform;
      if (previousZotero)
        Object.defineProperty(globalThis, "Zotero", previousZotero);
      else delete globalThis.Zotero;
    }
  });
  globalThis.oidcHostPlatform = { createServer: () => server };
  globalThis.Zotero = { locale };
  listener = await OidcHostAdapter.prototype.listen.call({}, path, accept);

  function send(overrides = {}) {
    const headers = new Map();
    let status;
    let byteString;
    handler(
      {
        method: "GET",
        path,
        httpVersion: "1.1",
        queryString: "state=live&code=synthetic-code",
        getHeader: (name) => (name === "Host" ? host : "fr-FR"),
        ...overrides,
      },
      {
        setHeader(name, value) {
          headers.set(name, value);
        },
        setStatusLine(...line) {
          status = line;
        },
        write(value) {
          byteString = value;
        },
      },
    );
    assert.equal(headers.get("Cache-Control"), "no-store");
    assert.equal(headers.get("Referrer-Policy"), "no-referrer");
    assert.equal(headers.get("Content-Type"), "text/html; charset=utf-8");
    assert.equal(headers.get("X-Content-Type-Options"), "nosniff");
    assert.doesNotMatch(
      byteString,
      // eslint-disable-next-line no-control-regex
      /[^\x00-\xff]/,
      "httpd requires a byte string",
    );
    const html = new TextDecoder("utf-8", { fatal: true }).decode(
      Buffer.from(byteString, "latin1"),
    );
    return { html, status, headers };
  }

  return { events, listener, send };
}

test("method, exact path, Host and every duplicate key are checked before handing off a callback", async (t) => {
  let calls = 0;
  let consumed = false;
  const { events, listener, send } = await listen(t, "en-US", (parameters) => {
    calls++;
    if (consumed || parameters.get("state") !== "live") return "invalid";
    assert.equal(parameters.get("code"), "synthetic-code");
    consumed = true;
    return "received";
  });
  assert.deepEqual(events, [
    ["start", -1],
    ["primary", "http", "127.0.0.1", port],
  ]);
  assert.equal(listener.redirectUri, `http://${host}${path}`);

  for (const request of [
    { method: "POST" },
    { method: "HEAD" },
    { path: "/wrong" },
    { path: "/imt-zotero-oidc/callback" },
    { path: `${path}/` },
    { path: path.toLowerCase() },
    { path: "/Zotero-Desktop/.v1/%43allback" },
    { path: "/Zotero-Desktop//.v1/Callback" },
    { path: "/Zotero-Desktop/./.v1/Callback" },
    { getHeader: () => `localhost:${port}` },
    { getHeader: () => "127.0.0.1:54322" },
    {
      getHeader: () => {
        throw new Error("missing Host");
      },
    },
    { queryString: "state=live&state=other&code=synthetic-code" },
    { queryString: "state=live&code=synthetic-code&%63ode=other" },
    { queryString: "state=live&code=synthetic-code&unused=x&unused=y" },
  ]) {
    const { html, status } = send(request);
    assert.deepEqual(status, ["1.1", 400, "Bad Request"]);
    assert.match(html, /<h1>Sign-in link invalid or expired<\/h1>/);
  }
  assert.equal(calls, 0);
  assert.equal(consumed, false);
  assert.equal(
    send({ queryString: "state=stale&code=synthetic-code" }).status[1],
    400,
  );
  assert.equal(consumed, false);
  assert.deepEqual(send().status, ["1.1", 200, "OK"]);
  assert.equal(send().status[1], 400);
  assert.equal(calls, 3);
  await listener.close();
  await listener.close();
  assert.deepEqual(
    events.filter(([event]) => event === "stop"),
    [["stop"]],
  );
});

test("every trusted or invalid outcome has fixed English and Chinese UTF-8 copy", async (t) => {
  const cases = [
    [
      "received",
      "code=synthetic-code",
      200,
      "Authorization successful",
      "授权成功",
    ],
    [
      "denied",
      "error=access_denied",
      200,
      "Authorization canceled",
      "授权已取消",
    ],
    [
      "failed",
      "error=synthetic-provider-error",
      200,
      "Authorization failed",
      "授权失败",
    ],
    [
      "invalid",
      "error=access_denied",
      400,
      "Sign-in link invalid or expired",
      "登录链接无效或已过期",
    ],
  ];
  for (const [locale, lang, titleIndex] of [
    ["en-GB", "en", 3],
    ["zh-TW", "zh-CN", 4],
  ]) {
    await t.test(locale, async (test) => {
      const outcomes = new Map(
        cases.map(([result]) => [`synthetic-${result}`, result]),
      );
      const { send } = await listen(test, locale, (parameters) =>
        outcomes.get(parameters.get("state")),
      );
      for (const row of cases) {
        const [result, payload, expectedStatus] = row;
        const queryString = `state=synthetic-${result}&${payload}`;
        const { html, status } = send({ queryString });
        assert.equal(status[1], expectedStatus);
        assert.ok(html.includes(`<html lang="${lang}">`));
        assert.ok(html.includes(`<h1>${row[titleIndex]}</h1>`));
        assert.equal(
          send({
            queryString: `${queryString}&error_description=synthetic-private-text&locale=fr-FR`,
          }).html,
          html,
        );
        assert.doesNotMatch(html, /synthetic-|access_denied|fr-FR|\uFFFD/);
        if (result === "received") {
          assert.ok(
            html.includes(
              lang === "en"
                ? "Return to Zotero’s Account section to check your sign-in status."
                : "请返回 Zotero 的「账号」查看登录状态。",
            ),
          );
        }
      }
    });
  }
});

test("unrecognized outcomes and handler exceptions stay generic and locale is not reflected", async (t) => {
  const { send } = await listen(
    t,
    'ar-XX" synthetic-locale="',
    (parameters) => {
      const value = parameters.get("state");
      if (value === "throw") throw new Error("synthetic-handler-details");
      if (value === "wrong-type") return true;
      return value === "unknown" ? "synthetic-unknown-outcome" : "invalid";
    },
  );
  const { html } = send();
  assert.match(html, /<html lang="en">/);
  assert.doesNotMatch(html, /synthetic-locale/);
  for (const state of ["throw", "wrong-type", "unknown"]) {
    const response = send({ queryString: `state=${state}` });
    assert.equal(response.status[1], 400);
    assert.equal(response.html, html);
  }
});

test("the receipt only loads its bundled logo and CSP-hashed inline script and style", async (t) => {
  const { send } = await listen(t, "zh-CN", () => "received");
  const { html, headers } = send();
  const directives = new Map(
    headers
      .get("Content-Security-Policy")
      .split("; ")
      .map((entry) => {
        const [name, ...value] = entry.split(" ");
        return [name, value.join(" ")];
      }),
  );
  const inlineHash = (tag) => {
    const contents = html.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`))[1];
    return `'sha256-${createHash("sha256").update(contents).digest("base64")}'`;
  };
  for (const directive of [
    "default-src",
    "base-uri",
    "form-action",
    "frame-ancestors",
  ]) {
    assert.equal(directives.get(directive), "'none'");
  }
  assert.equal(directives.get("script-src"), inlineHash("script"));
  assert.equal(directives.get("style-src"), inlineHash("style"));
  assert.equal(directives.get("img-src"), "data:");
  assert.equal(directives.size, 7);
  const logo = await readFile(
    new URL("../addon/content/icons/favicon.png", import.meta.url),
  );
  assert.deepEqual(
    Array.from(html.matchAll(/\b(?:href|src)="([^"]+)"/g), (match) => match[1]),
    Array(2).fill(`data:image/png;base64,${logo.toString("base64")}`),
  );
  assert.doesNotMatch(html, /\bon\w+=/i);
});

test("the fixed script removes both URL components and the page explains manual close", async (t) => {
  for (const [locale, closeHelp] of [
    ["en-US", "You can close this tab."],
    ["zh-CN", "你可以关闭这个标签页。"],
  ]) {
    const { send } = await listen(t, locale, () => "received");
    const { html } = send();
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    assert.equal(html.split(closeHelp).length - 1, 1);
    assert.doesNotMatch(html, /<button\b|<a\b|window\.close/);

    for (const historyBlocked of [false, true]) {
      const clean = `http://${host}${path}`;
      const location = {
        href: `${clean}?code=synthetic-code#synthetic-fragment`,
      };
      runInNewContext(script, {
        URL,
        location,
        history: {
          replaceState(state, title, url) {
            assert.equal(state, null);
            assert.equal(title, "");
            assert.equal(url, clean);
            if (historyBlocked) throw new Error("history unavailable");
            location.href = url;
          },
        },
      });
      if (!historyBlocked) assert.equal(location.href, clean);
    }
  }
});
