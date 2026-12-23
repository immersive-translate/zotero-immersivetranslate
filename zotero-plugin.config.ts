import { defineConfig } from "zotero-plugin-scaffold";
import { readFileSync } from "node:fs";
import pkg from "./package.json";
import { includesPdfAudience } from "./src/modules/oidc/release-audience";
import { releaseIssuers } from "./src/modules/oidc/release-issuers";

function registeredCallbackPath(redirectUris: unknown): string {
  const origin = "http://127.0.0.1";
  const invalid =
    "OIDC export must contain one canonical IPv4 loopback redirect URI with a nonempty path and no port.";
  const redirect =
    Array.isArray(redirectUris) && redirectUris.length === 1
      ? redirectUris[0]
      : undefined;
  if (typeof redirect !== "string" || !redirect.startsWith(`${origin}/`))
    throw new Error(invalid);
  const path = redirect.slice(origin.length);
  // Allow RFC 3986 path characters except percent escapes and wildcards. Keep the raw path; never normalize it.
  if (
    path === "/" ||
    /[^A-Za-z0-9._~!$&'()+,;=:@/-]/.test(path) ||
    path.includes("//") ||
    /\/\.{1,2}(?:\/|$)/.test(path)
  )
    throw new Error(invalid);
  return path;
}

function oidcRelease() {
  const environment =
    process.env.NODE_ENV === "development" ? "test" : "production";
  const issuer = releaseIssuers[environment];
  const raw = process.env.ZOTERO_OIDC_EXPORT_JSON;
  if (!raw)
    throw new Error(
      "OIDC release configuration missing: provide the nonsecret management export.",
    );
  if (
    environment === "production" &&
    process.env.ZOTERO_OIDC_ISSUER !== issuer
  ) {
    throw new Error(
      "Production builds require the canonical production OIDC issuer.",
    );
  }
  const data: unknown = JSON.parse(raw);
  if (!data || typeof data !== "object" || Array.isArray(data))
    throw new Error("Invalid OIDC management export.");
  if (
    Object.keys(data).sort().join() !==
      "audience,client_id,discovery_url,grant_types,redirect_uris,response_types,scope,token_endpoint_auth_method" ||
    !("discovery_url" in data) ||
    typeof data.discovery_url !== "string" ||
    !("client_id" in data) ||
    typeof data.client_id !== "string" ||
    !data.client_id ||
    !("scope" in data) ||
    data.scope !==
      "openid offline_access account:read pdf-translate:submit pdf-translate:read" ||
    !("token_endpoint_auth_method" in data) ||
    data.token_endpoint_auth_method !== "none" ||
    !("redirect_uris" in data) ||
    !("audience" in data) ||
    !includesPdfAudience(data.audience) ||
    !("grant_types" in data) ||
    JSON.stringify(data.grant_types) !==
      '["authorization_code","refresh_token"]' ||
    !("response_types" in data) ||
    JSON.stringify(data.response_types) !== '["code"]'
  )
    throw new Error("Export is not the fixed Zotero native grant.");
  const callbackPath = registeredCallbackPath(data.redirect_uris);
  const expected = new URL(issuer);
  const discovery = new URL(data.discovery_url);
  if (
    expected.protocol !== "https:" ||
    expected.username ||
    expected.password ||
    expected.search ||
    expected.hash ||
    discovery.protocol !== "https:" ||
    discovery.origin !== expected.origin ||
    discovery.username ||
    discovery.password ||
    discovery.search ||
    discovery.hash
  )
    throw new Error("Invalid OIDC issuer/discovery environment.");
  return JSON.stringify({
    environment,
    issuer,
    discoveryUrl: data.discovery_url,
    clientId: data.client_id,
    callbackPath,
    audience: data.audience,
  });
}

const toolkitImportHelperBefore =
  'if (typeof ChromeUtils.import === "undefined") return ChromeUtils.importESModule(path, { global: "contextual" });\n\tif (path.endsWith(".sys.mjs")) path = path.replace(/\\.sys\\.mjs$/, ".jsm");\n\treturn ChromeUtils.import(path);';

const toolkitImportHelperAfter =
  'try {\n\t\treturn ChromeUtils.importESModule(path, { global: "contextual" });\n\t} catch (error) {\n\t\tif (typeof ChromeUtils["import"] === "undefined") throw error;\n\t}\n\tif (path.endsWith(".sys.mjs")) path = path.replace(/\\.sys\\.mjs$/, ".jsm");\n\treturn ChromeUtils["import"](path);';

const toolkitImportCompatPlugin = {
  name: "toolkit-import-compat",
  setup(build: any) {
    build.onLoad(
      { filter: /zotero-plugin-toolkit\/dist\/index\.js$/ },
      (args: { path: string }) => {
        const source = readFileSync(args.path, "utf8");
        if (!source.includes(toolkitImportHelperBefore)) {
          throw new Error(
            "zotero-plugin-toolkit import helper shape changed; update toolkit-import-compat patch before building.",
          );
        }
        return {
          contents: source.replace(
            toolkitImportHelperBefore,
            toolkitImportHelperAfter,
          ),
          loader: "js",
        };
      },
    );
  },
};

export default defineConfig({
  source: ["src", "addon"],
  dist: "dist",
  name: pkg.config.addonName,
  id: pkg.config.addonID,
  namespace: pkg.config.addonRef,
  updateURL: `https://github.com/{{owner}}/{{repo}}/releases/download/release/${
    pkg.version.includes("-") ? "update-beta.json" : "update.json"
  }`,
  xpiName: pkg.config.xpiName,
  xpiDownloadLink:
    "https://github.com/{{owner}}/{{repo}}/releases/download/v{{version}}/{{xpiName}}.xpi",

  // Only scaffold's disposable default profile may replace a same-ID XPI with a dev proxy.
  server: {
    asProxy:
      !process.env.ZOTERO_PLUGIN_PROFILE_PATH &&
      !process.env.ZOTERO_PLUGIN_DATA_DIR,
  },

  build: {
    assets: ["addon/**/*.*"],
    define: {
      ...pkg.config,
      author: pkg.author,
      description: pkg.description,
      homepage: pkg.homepage,
      buildVersion: pkg.version,
      buildTime: "{{buildTime}}",
    },
    prefs: {
      prefix: pkg.config.prefsPrefix,
    },
    esbuildOptions: [
      {
        entryPoints: ["src/index.ts"],
        define: {
          __env__: `"${process.env.NODE_ENV}"`,
          __OIDC_RELEASE__: oidcRelease(),
          __NEW_GA_MEASUREMENT_ID__: `"${process.env.NEW_GA_MEASUREMENT_ID}"`,
          __NEW_GA_API_SECRET__: `"${process.env.NEW_GA_API_SECRET}"`,
          __OLD_GA_MEASUREMENT_ID__: `"${process.env.OLD_GA_MEASUREMENT_ID}"`,
          __OLD_GA_API_SECRET__: `"${process.env.OLD_GA_API_SECRET}"`,
        },
        bundle: true,
        plugins: [toolkitImportCompatPlugin],
        target: "firefox115",
        outfile: `dist/addon/content/scripts/${pkg.config.addonRef}.js`,
      },
    ],
  },

  // If you need to see a more detailed log, uncomment the following line:
  // logLevel: "trace",
});
