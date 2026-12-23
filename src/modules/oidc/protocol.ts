import * as oauth from "oauth4webapi";
import type { OidcHostAdapter, LoopbackListener } from "./host-adapter";
import type { ReleaseConfiguration } from "./release-config";
import { includesPdfAudience, pdfAudience } from "./release-audience";
import type { RefreshCredential } from "./credential-store";
import {
  futureMembershipExpiry,
  type OidcProtocol,
  type SessionProfile,
  type SessionTokens,
} from "./session-owner";
import { Binding, OidcError } from "./types";
import type { FetchTransport } from "./api-client";

const scope =
  "openid offline_access account:read pdf-translate:submit pdf-translate:read";
const networkBudget = 30000;
const profileBudget = 2000;
const loginBudget = 5 * 60 * 1000;

function profileText(value: unknown, limit: number): string | undefined {
  if (
    typeof value !== "string" ||
    value.length > limit ||
    /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(value)
  )
    return;
  return value.trim() || undefined;
}

function maskEmail(value: unknown): string | undefined {
  const text = profileText(value, 254);
  if (!text) return;
  const address = /^([^\s@<>()",:;\\[\]]+)@([^\s@]+)$/u.exec(text);
  if (!address) return;
  const [, local, domain] = address;
  if (
    local.length > 64 ||
    local.startsWith(".") ||
    local.endsWith(".") ||
    local.includes("..")
  )
    return;
  const labels = domain.split(".");
  if (
    labels.length < 2 ||
    labels.some(
      (label) =>
        !/^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N}-]{0,61}[\p{L}\p{M}\p{N}])?$/u.test(
          label,
        ),
    )
  )
    return;
  let initial = "";
  let visible = 0;
  // Do not disclose an initial for joined sequences or flags whose visible length is ambiguous.
  if (!/[\p{Join_Control}\p{Regional_Indicator}]/u.test(local)) {
    for (const character of local) {
      if (
        /[\p{M}\p{Cf}\p{Default_Ignorable_Code_Point}\p{Emoji_Modifier}]/u.test(
          character,
        )
      )
        continue;
      initial ||= character;
      if (++visible === 3) break;
    }
  }
  const mask = "***";
  const withInitial = `${initial}${mask}`;
  if (visible >= 3 && local !== mask && withInitial !== local)
    return `${withInitial}@${domain}`;
  // A literal mask may itself be the account's full local part.
  return `${local === mask ? "•••" : mask}@${domain}`;
}

function profileName(value: unknown): string | undefined {
  const text = profileText(value, 128);
  // Reject mixed-in addresses as well as masking a bare email-shaped display name.
  return text?.includes("@") ? maskEmail(text) : text;
}

function profilePicture(value: unknown): string | undefined {
  const text = profileText(value, 2048);
  // Reject embedded addresses rather than handing them to the preferences document.
  if (!text || !/^https:\/\/[^/]/i.test(text) || /[\s\\@]|%40/i.test(text))
    return;
  try {
    const url = new URL(text);
    if (
      url.protocol === "https:" &&
      !url.username &&
      !url.password &&
      url.href.length <= 2048
    )
      return url.href;
  } catch {
    /* Invalid optional picture. */
  }
}

function displayProfile(
  claims: Readonly<Record<string, unknown>>,
): SessionProfile | undefined {
  const displayName = profileName(claims.nickname) ?? profileName(claims.name);
  const maskedEmail = maskEmail(claims.email);
  const picture = profilePicture(claims.picture);
  if (!displayName && !maskedEmail && !picture) return;
  return {
    ...(displayName && { displayName }),
    ...(maskedEmail && { maskedEmail }),
    ...(picture && { picture }),
  };
}

function parseMembership(value: unknown): SessionProfile["membership"] {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return;
  const { tier, expiresAt } = value as Readonly<Record<string, unknown>>;
  if (tier === "none" && expiresAt === null) return { tier, expiresAt };
  if (
    (tier === "pro" || tier === "max") &&
    (expiresAt === null ||
      (typeof expiresAt === "string" &&
        futureMembershipExpiry(expiresAt) !== undefined))
  )
    return { tier, expiresAt };
}

/** Protocol operations use the unmodified pinned SDK, including explicit JWS verification. */
export class ZoteroOidcProtocol implements OidcProtocol {
  private active:
    | { controller: AbortController; done: Promise<SessionTokens> }
    | undefined;
  private readonly client: oauth.Client;
  private readonly authorizationAudience: string;
  constructor(
    private host: Pick<OidcHostAdapter, "listen" | "openBrowser">,
    private config: Omit<ReleaseConfiguration, "audience"> & {
      audience?: readonly string[];
    },
    private transport: FetchTransport = (url, init) => fetch(url, init),
  ) {
    this.client = { client_id: config.clientId, [oauth.clockTolerance]: 0 };
    const audience =
      config.audience === undefined ? [pdfAudience] : config.audience;
    if (!includesPdfAudience(audience))
      throw new OidcError("release_configuration_invalid");
    this.authorizationAudience = audience.join(" ");
  }
  private trusted(url: string): URL {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      throw new OidcError("oauth_endpoint_invalid");
    }
    if (
      target.protocol !== "https:" ||
      target.origin !== new URL(this.config.issuer).origin ||
      target.username ||
      target.password ||
      target.hash
    )
      throw new OidcError("oauth_endpoint_invalid");
    return target;
  }
  private requireTrustedEndpoint(endpoint: unknown): void {
    if (typeof endpoint !== "string" || !endpoint)
      throw new OidcError("oauth_endpoint_missing");
    this.trusted(endpoint);
  }
  private readonly oauthFetch = async (
    url: string,
    init: RequestInit,
  ): Promise<Response> => {
    this.trusted(url);
    try {
      const response = await this.transport(url, {
        ...init,
        credentials: "omit",
        redirect: "error",
        referrerPolicy: "no-referrer",
        cache: "no-store",
      });
      if (response.redirected) throw new OidcError("oauth_response_unknown");
      return response;
    } catch {
      throw new OidcError("oauth_response_unknown");
    }
  };
  private options(signal: AbortSignal) {
    return { signal, [oauth.customFetch]: this.oauthFetch };
  }
  private check(signal: AbortSignal): void {
    if (signal.aborted) throw new OidcError("oauth_cancelled");
  }
  private async discovery(
    signal: AbortSignal,
  ): Promise<oauth.AuthorizationServer> {
    this.trusted(this.config.discoveryUrl);
    const response = await this.oauthFetch(this.config.discoveryUrl, {
      signal,
      method: "GET",
    });
    const server = await oauth.processDiscoveryResponse(
      new URL(this.config.issuer),
      response,
    );
    if (server.issuer !== this.config.issuer)
      throw new OidcError("oauth_issuer_mismatch");
    for (const key of [
      "authorization_endpoint",
      "token_endpoint",
      "revocation_endpoint",
      "jwks_uri",
    ] as const) {
      this.requireTrustedEndpoint(server[key]);
    }
    this.check(signal);
    return server;
  }
  private failure(error: unknown): OidcError {
    if (error instanceof OidcError) return error;
    if (
      error instanceof oauth.ResponseBodyError &&
      error.status === 400 &&
      error.error === "invalid_grant"
    )
      return new OidcError("oauth_invalid_grant");
    return new OidcError("oauth_validation_failed");
  }
  private tokens(
    server: oauth.AuthorizationServer,
    result: oauth.TokenEndpointResponse,
    sub: string,
    nonce: string,
    profile: SessionProfile | undefined,
    issuedByMs: number,
    previousRefresh?: string,
  ): SessionTokens {
    if (
      result.token_type.toLowerCase() !== "bearer" ||
      !/^[A-Za-z0-9\-._~+/]+={0,}$/.test(result.access_token) ||
      result.access_token.length > 8192
    )
      throw new OidcError("oauth_token_invalid");
    const refreshToken = result.refresh_token || previousRefresh;
    if (!refreshToken) throw new OidcError("oauth_refresh_missing");
    return {
      accessToken: result.access_token,
      accessTokenExpiresAtMs:
        issuedByMs + Math.min(result.expires_in ?? 0, 3600) * 1000,
      refreshToken,
      nonce,
      sub,
      ...(profile && { profile }),
      readProfile: this.profileReader(server),
    };
  }
  private async userInfoProfile(
    server: oauth.AuthorizationServer,
    accessToken: string,
    sub: string,
    signal: AbortSignal,
  ): Promise<SessionProfile | undefined> {
    this.check(signal);
    // UserInfo is optional for a verified ID token, but required if it establishes the subject.
    this.requireTrustedEndpoint(server.userinfo_endpoint);
    const response = await oauth.userInfoRequest(
      server,
      this.client,
      accessToken,
      this.options(signal),
    );
    this.check(signal);
    const claims = await oauth.processUserInfoResponse(
      server,
      this.client,
      sub,
      response,
    );
    this.check(signal);
    if (
      response.headers
        .get("Content-Type")
        ?.split(";", 1)[0]
        .trim()
        .toLowerCase() === "application/jwt"
    )
      await oauth.validateApplicationLevelSignature(
        server,
        response,
        this.options(signal),
      );
    this.check(signal);
    return displayProfile(claims);
  }
  private profileReader(
    server: oauth.AuthorizationServer,
  ): NonNullable<SessionTokens["readProfile"]> {
    // Reuse discovery, but take the active token and validated subject from the owner at each read.
    return (accessToken, sub, signal) =>
      this.bounded(
        signal,
        (current) => this.userInfoProfile(server, accessToken, sub, current),
        profileBudget,
      );
  }
  membership(
    accessToken: string,
    sub: string,
    signal: AbortSignal,
  ): Promise<SessionProfile["membership"]> {
    return this.bounded(
      signal,
      async (current) => {
        const url = new URL("/oidc/membership", this.config.apiBase);
        if (url.protocol !== "https:" || url.username || url.password)
          throw new OidcError("membership_unavailable");
        const response = await this.transport(url.href, {
          method: "GET",
          signal: current,
          credentials: "omit",
          redirect: "error",
          referrerPolicy: "no-referrer",
          cache: "no-store",
          headers: { Authorization: `Bearer ${accessToken}` },
        });
        if (response.redirected) throw new OidcError("membership_unavailable");
        const data: unknown = await response.json();
        this.check(current);
        if (!data || typeof data !== "object" || Array.isArray(data)) return;
        if (
          response.status === 401 &&
          Object.keys(data).length === 1 &&
          "error" in data &&
          data.error === "oidc_invalid_token"
        )
          throw new OidcError("membership_invalid_token");
        if (
          response.status === 200 &&
          "sub" in data &&
          data.sub === sub &&
          "membership" in data
        ) {
          return parseMembership(data.membership);
        }
      },
      profileBudget,
    );
  }
  login(signal: AbortSignal): Promise<SessionTokens> {
    if (this.active)
      return Promise.reject(new OidcError("oauth_login_in_progress"));
    const controller = new AbortController();
    const done = this.authorize(signal, controller);
    const active = { controller, done };
    this.active = active;
    void done
      .finally(() => {
        if (this.active === active) this.active = undefined;
      })
      .catch(() => undefined);
    return done;
  }
  private async authorize(
    parent: AbortSignal,
    controller: AbortController,
  ): Promise<SessionTokens> {
    let expired = false;
    let listener: LoopbackListener | undefined;
    let resolveCallback!: (params: URLSearchParams) => void;
    let rejectCallback!: (error: unknown) => void;
    // Promise.withResolvers is unavailable on the firefox115 target.
    const callback = new Promise<URLSearchParams>((resolve, reject) => {
      resolveCallback = resolve;
      rejectCallback = reject;
    });
    void callback.catch(() => undefined);
    const abort = () => controller.abort();
    const cancelled = () =>
      rejectCallback(
        new OidcError(expired ? "oauth_login_timeout" : "oauth_cancelled"),
      );
    controller.signal.addEventListener("abort", cancelled, { once: true });
    parent.addEventListener("abort", abort, { once: true });
    if (parent.aborted) controller.abort();
    const timer = setTimeout(() => {
      expired = true;
      controller.abort();
    }, loginBudget);
    try {
      this.check(controller.signal);
      const server = await this.discovery(controller.signal);
      const state = oauth.generateRandomState();
      const verifier = oauth.generateRandomCodeVerifier();
      const nonce = oauth.generateRandomNonce();
      const challenge = await oauth.calculatePKCECodeChallenge(verifier);
      let consumed = false;
      listener = await this.host.listen(this.config.callbackPath, (params) => {
        if (params.has("code") && params.has("error")) return "invalid";
        if (
          consumed ||
          controller.signal.aborted ||
          params.get("state") !== state
        )
          return "invalid";
        let checked: URLSearchParams;
        try {
          checked = oauth.validateAuthResponse(
            server,
            this.client,
            params,
            state,
          );
        } catch (error) {
          if (error instanceof oauth.AuthorizationResponseError) {
            consumed = true;
            const denied = error.error === "access_denied";
            rejectCallback(
              new OidcError(
                denied
                  ? "oauth_authorization_denied"
                  : "oauth_validation_failed",
              ),
            );
            return denied ? "denied" : "failed";
          }
          return "invalid";
        }
        if (!checked.get("code")) return "invalid";
        consumed = true;
        resolveCallback(checked);
        return "received";
      });
      this.check(controller.signal);
      const redirectUri = listener.redirectUri;
      const url = this.trusted(server.authorization_endpoint!);
      for (const [key, value] of Object.entries({
        client_id: this.client.client_id,
        response_type: "code",
        redirect_uri: redirectUri,
        scope,
        audience: this.authorizationAudience,
        state,
        nonce,
        code_challenge: challenge,
        code_challenge_method: "S256",
      }))
        url.searchParams.set(key, value);
      this.host.openBrowser(url);
      const parameters = await callback;
      this.check(controller.signal);
      await listener.close();
      const issuedByMs = Date.now();
      const response = await oauth.authorizationCodeGrantRequest(
        server,
        this.client,
        oauth.None(),
        parameters,
        redirectUri,
        verifier,
        this.options(controller.signal),
      );
      const result = await oauth.processAuthorizationCodeResponse(
        server,
        this.client,
        response,
        { expectedNonce: nonce, requireIdToken: true },
      );
      await oauth.validateApplicationLevelSignature(
        server,
        response,
        this.options(controller.signal),
      );
      this.check(controller.signal);
      const claims = oauth.getValidatedIdTokenClaims(result);
      if (!claims || typeof claims.sub !== "string" || !claims.sub)
        throw new OidcError("oauth_subject_invalid");
      if (claims.azp !== undefined && claims.azp !== this.client.client_id)
        throw new OidcError("oauth_validation_failed");
      return this.tokens(
        server,
        result,
        claims.sub,
        nonce,
        displayProfile(claims),
        issuedByMs,
      );
    } catch (error) {
      if (controller.signal.aborted)
        throw new OidcError(
          expired ? "oauth_login_timeout" : "oauth_cancelled",
        );
      throw this.failure(error);
    } finally {
      clearTimeout(timer);
      parent.removeEventListener("abort", abort);
      controller.signal.removeEventListener("abort", cancelled);
      await listener?.close();
    }
  }
  private async bounded<T>(
    parent: AbortSignal,
    work: (signal: AbortSignal) => Promise<T>,
    budget = networkBudget,
  ): Promise<T> {
    const controller = new AbortController();
    let timedOut = false;
    const abort = () => controller.abort();
    let cancelled!: () => void;
    const stopped = new Promise<never>((_, reject) => {
      cancelled = () =>
        reject(new OidcError(timedOut ? "oauth_timeout" : "oauth_cancelled"));
    });
    controller.signal.addEventListener("abort", cancelled, { once: true });
    parent.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => {
      timedOut = true;
      abort();
    }, budget);
    try {
      this.check(parent);
      return await Promise.race([stopped, work(controller.signal)]);
    } catch (error) {
      throw this.failure(error);
    } finally {
      clearTimeout(timer);
      parent.removeEventListener("abort", abort);
      controller.signal.removeEventListener("abort", cancelled);
    }
  }
  async refresh(
    binding: Binding,
    credential: RefreshCredential,
    signal: AbortSignal,
    onVerificationPending?: () => void,
  ): Promise<SessionTokens> {
    if (
      binding.environment !== this.config.environment ||
      binding.issuer !== this.config.issuer ||
      binding.clientId !== this.config.clientId
    )
      throw new OidcError("credential_binding_mismatch");
    const deadline = Date.now() + networkBudget;
    let sent = false;
    let issuedByMs = 0;
    let status: number | undefined;
    const { server, response, result } = await this.bounded(
      signal,
      async (current) => {
        const server = await this.discovery(current);
        const response = await oauth.refreshTokenGrantRequest(
          server,
          this.client,
          oauth.None(),
          credential.refreshToken,
          {
            signal: current,
            [oauth.customFetch]: (url, init) => {
              this.trusted(url);
              this.check(current);
              if (typeof Services !== "undefined" && Services.io.offline)
                throw new OidcError("oauth_refresh_unavailable");
              sent = true;
              issuedByMs = Date.now();
              return this.oauthFetch(url, init);
            },
          },
        );
        status = response.status;
        // The SDK only parses OAuth response errors for 4xx. A generic
        // upstream 5xx cannot tell us whether the refresh token rotated.
        if (status >= 500) {
          const refusal: unknown = await response.json().catch(() => undefined);
          this.check(current);
          if (
            typeof refusal === "object" &&
            refusal !== null &&
            !Array.isArray(refusal) &&
            "error" in refusal &&
            refusal.error === "temporarily_unavailable"
          )
            throw new OidcError("oauth_refresh_unavailable");
          throw new OidcError("oauth_response_unknown");
        }
        try {
          const result = await oauth.processRefreshTokenResponse(
            server,
            this.client,
            response,
          );
          this.check(current);
          return { server, response, result };
        } catch (error) {
          if (
            typeof error === "object" &&
            error !== null &&
            "code" in error &&
            error.code === oauth.PARSE_ERROR
          ) {
            throw new OidcError("oauth_response_unknown");
          }
          throw error;
        }
      },
    ).catch((error) => {
      this.check(signal);
      if (!sent) throw new OidcError("oauth_refresh_unavailable");
      if (
        error instanceof OidcError &&
        ["oauth_invalid_grant", "oauth_refresh_unavailable"].includes(
          error.classification,
        )
      )
        throw error;
      if (
        status === undefined ||
        status >= 500 ||
        (error instanceof OidcError && error.classification === "oauth_timeout")
      ) {
        throw new OidcError("oauth_response_unknown");
      }
      throw error;
    });
    this.check(signal);
    if (result.id_token) {
      const claims = oauth.getValidatedIdTokenClaims(result);
      if (
        !claims ||
        claims.sub !== binding.sub ||
        (claims.nonce !== undefined && claims.nonce !== credential.nonce)
      )
        throw new OidcError("oauth_subject_or_nonce_mismatch");
      if (claims.azp !== undefined && claims.azp !== this.client.client_id)
        throw new OidcError("oauth_validation_failed");
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new OidcError("oauth_timeout");
      await this.bounded(
        signal,
        (current) =>
          oauth.validateApplicationLevelSignature(
            server,
            response,
            this.options(current),
          ),
        remaining,
      );
      this.check(signal);
      return this.tokens(
        server,
        result,
        binding.sub,
        credential.nonce,
        displayProfile(claims),
        issuedByMs,
        credential.refreshToken,
      );
    }
    onVerificationPending?.();
    const verify = () =>
      this.bounded(
        signal,
        (current) =>
          this.userInfoProfile(
            server,
            result.access_token,
            binding.sub,
            current,
          ),
        profileBudget,
      );
    let profile: SessionProfile | undefined;
    try {
      profile = await verify();
    } catch (error) {
      if (
        !(error instanceof OidcError) ||
        error.classification !== "oauth_timeout" ||
        signal.aborted
      )
        throw error;
      profile = await verify();
    }
    this.check(signal);
    const tokens = this.tokens(
      server,
      result,
      binding.sub,
      credential.nonce,
      profile,
      issuedByMs,
      credential.refreshToken,
    );
    tokens.userInfoChecked = true;
    return tokens;
  }
  revoke(refreshToken: string, signal: AbortSignal): Promise<void> {
    return this.bounded(signal, async (current) => {
      const server = await this.discovery(current);
      const response = await oauth.revocationRequest(
        server,
        this.client,
        oauth.None(),
        refreshToken,
        {
          ...this.options(current),
          additionalParameters: { token_type_hint: "refresh_token" },
        },
      );
      await oauth.processRevocationResponse(response);
      this.check(current);
    });
  }
  async cancel(): Promise<void> {
    const active = this.active;
    if (!active) return;
    active.controller.abort();
    await active.done.catch(() => undefined);
  }
}
