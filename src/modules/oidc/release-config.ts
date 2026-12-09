import { OidcError } from "./types";
import { BASE_URL, BASE_URL_TEST } from "../../utils/const";
import { includesPdfAudience } from "./release-audience";
import { releaseIssuers } from "./release-issuers";
export type ReleaseConfiguration = {
  environment: "test" | "production";
  issuer: string;
  discoveryUrl: string;
  clientId: string;
  readonly callbackPath: string;
  readonly audience: readonly string[];
  apiBase: string;
};
declare const __OIDC_RELEASE__: unknown;
export function releaseConfiguration(): ReleaseConfiguration {
  const value = __OIDC_RELEASE__;
  if (
    !value ||
    typeof value !== "object" ||
    !("environment" in value) ||
    !("issuer" in value) ||
    !("discoveryUrl" in value) ||
    !("clientId" in value) ||
    !("callbackPath" in value) ||
    (value.environment !== "test" && value.environment !== "production") ||
    typeof value.issuer !== "string" ||
    typeof value.discoveryUrl !== "string" ||
    typeof value.clientId !== "string" ||
    !value.clientId ||
    typeof value.callbackPath !== "string" ||
    !value.callbackPath
  )
    throw new OidcError("release_configuration_missing");
  const expected = addon.data.env === "development" ? "test" : "production";
  if (
    value.environment !== expected ||
    value.issuer !== releaseIssuers[expected]
  )
    throw new OidcError("release_environment_mismatch");
  if (!("audience" in value) || !includesPdfAudience(value.audience))
    throw new OidcError("release_configuration_invalid");
  const issuer = new URL(value.issuer);
  const discovery = new URL(value.discoveryUrl);
  if (
    issuer.protocol !== "https:" ||
    issuer.username ||
    issuer.password ||
    issuer.search ||
    issuer.hash ||
    discovery.protocol !== "https:" ||
    discovery.origin !== issuer.origin ||
    discovery.username ||
    discovery.password ||
    discovery.search ||
    discovery.hash
  )
    throw new OidcError("release_configuration_invalid");
  return {
    environment: expected,
    issuer: value.issuer,
    discoveryUrl: value.discoveryUrl,
    clientId: value.clientId,
    callbackPath: value.callbackPath,
    audience: value.audience,
    apiBase: expected === "test" ? BASE_URL_TEST : BASE_URL,
  };
}
