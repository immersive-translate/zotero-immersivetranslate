import { Lease, OidcError } from "./types";

export interface ApiSession {
  capture(): Lease;
  assert(lease: Lease): void;
  accessToken(lease: Lease): string;
  prepareAccess?(lease: Lease, readOnly: boolean): Promise<void>;
  refresh(lease: Lease, rejectedToken: string): Promise<void>;
}
export class CreateTokenRejected extends OidcError {
  #refresh: () => Promise<void>;
  constructor(refresh: () => Promise<void>) {
    super("guard_invalid_token");
    this.#refresh = refresh;
  }
  refresh(): Promise<void> {
    return this.#refresh();
  }
}
export type FetchTransport = (
  url: string,
  init: RequestInit,
) => Promise<Response>;
export function httpsUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new OidcError("file_transport_configuration");
  }
  if (url.protocol !== "https:" || url.username || url.password || url.hash)
    throw new OidcError("file_transport_configuration");
  return url;
}
const defaultRequestTimeoutMs = 30000;
const defaultFileTimeoutMs = 120000;

export class ZoteroApiClient {
  private requestTimeoutMs: number;
  private fileTimeoutMs: number;
  constructor(
    private base: string,
    private session: ApiSession,
    private transport: FetchTransport = (url, init) => fetch(url, init),
    timeouts?: { requestMs?: number; fileMs?: number },
  ) {
    const url = httpsUrl(base);
    if (url.search || !url.pathname.endsWith("/zotero"))
      throw new OidcError("api_configuration_invalid");
    this.requestTimeoutMs = timeouts?.requestMs ?? defaultRequestTimeoutMs;
    this.fileTimeoutMs = timeouts?.fileMs ?? defaultFileTimeoutMs;
  }
  private async withTimeout<T>(
    parent: AbortSignal,
    budgetMs: number,
    work: (signal: AbortSignal) => Promise<T>,
    abortClassification: string,
  ): Promise<T> {
    if (parent.aborted) throw new OidcError(abortClassification);
    const controller = new AbortController();
    const abort = () => controller.abort();
    let onAbort!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new OidcError(abortClassification));
    });
    controller.signal.addEventListener("abort", onAbort, { once: true });
    parent.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(abort, budgetMs);
    try {
      return await Promise.race([aborted, work(controller.signal)]);
    } finally {
      clearTimeout(timer);
      parent.removeEventListener("abort", abort);
      controller.signal.removeEventListener("abort", onAbort);
    }
  }
  async request(
    path: string,
    method: "GET" | "POST",
    body?: unknown,
    params?: Record<string, string | number>,
    captured?: Lease,
  ): Promise<unknown> {
    if (
      !(
        path === "/pdf-upload-url" ||
        path === "/pdf-count" ||
        path === "/backend-babel-pdf" ||
        path === "/pdf/record-list" ||
        /^\/pdf\/[^/]+\/(process|temp-url)$/.test(path)
      )
    )
      throw new OidcError("api_path_invalid");
    const expected =
      path === "/pdf-count" || path === "/backend-babel-pdf" ? "POST" : "GET";
    if (method !== expected) throw new OidcError("api_method_invalid");
    const lease = captured || this.session.capture();
    const readOnly = path !== "/backend-babel-pdf";
    const url = new URL(this.base + path);
    for (const [key, value] of Object.entries(params || {}))
      url.searchParams.set(key, String(value));
    for (let attempt = 0; attempt < 2; attempt++) {
      if (readOnly && attempt === 0)
        await this.session.prepareAccess?.(lease, true);
      this.session.assert(lease);
      const token = this.session.accessToken(lease);
      let response: Response;
      let data: unknown;
      try {
        ({ response, data } = await this.withTimeout(
          lease.signal,
          this.requestTimeoutMs,
          async (signal) => {
            let res: Response;
            try {
              res = await this.transport(url.href, {
                method,
                body: body === undefined ? undefined : JSON.stringify(body),
                signal,
                credentials: "omit",
                redirect: "error",
                referrerPolicy: "no-referrer",
                cache: "no-store",
                headers: {
                  "X-IMT-Auth-Type": "oidc",
                  Authorization: `Bearer ${token}`,
                  ...(body === undefined
                    ? {}
                    : { "Content-Type": "application/json" }),
                },
              });
            } catch {
              throw new OidcError("business_response_unknown");
            }
            this.session.assert(lease);
            if (res.redirected)
              throw new OidcError("business_response_unknown");
            try {
              return { response: res, data: await res.json() };
            } catch {
              throw new OidcError(
                signal.aborted
                  ? "business_response_unknown"
                  : "business_response_invalid",
              );
            }
          },
          "business_response_unknown",
        ));
      } catch (error) {
        if (error instanceof OidcError) throw error;
        throw new OidcError("business_response_unknown");
      }
      this.session.assert(lease);
      const error =
        data && typeof data === "object" && "error" in data
          ? data.error
          : undefined;
      const guard =
        data && typeof data === "object" && Object.keys(data).length === 1;
      if (
        guard &&
        response.status === 401 &&
        error === "zotero_oidc_invalid_token"
      ) {
        if (!readOnly)
          throw new CreateTokenRejected(() =>
            this.session.refresh(lease, token),
          );
        if (attempt) throw new OidcError("guard_invalid_token");
        await this.session.refresh(lease, token);
        this.session.assert(lease);
        continue;
      }
      if (guard && response.status === 403 && error === "zotero_oidc_forbidden")
        throw new OidcError("guard_forbidden");
      if (
        guard &&
        response.status === 503 &&
        error === "zotero_oidc_unavailable"
      )
        throw new OidcError("guard_unavailable");
      if (guard && response.status === 503 && error === "oidc_auth_disabled")
        throw new OidcError("guard_auth_disabled");
      if (!response.ok) throw new OidcError("business_rejected");
      // PDF progress is returned directly by its controller, but its DTO also
      // carries { code, data }. An HTTP 200 can still mean missing progress (-2).
      if (
        !data ||
        typeof data !== "object" ||
        !("code" in data) ||
        data.code !== 0 ||
        !("data" in data)
      )
        throw new OidcError("business_rejected");
      return data.data;
    }
    throw new OidcError("guard_invalid_token");
  }
  async file(
    url: string,
    method: "GET" | "PUT",
    signal: AbortSignal,
    body?: BodyInit,
  ): Promise<ArrayBuffer> {
    httpsUrl(url); // Check before invoking transport; never log the URL or its exception.
    try {
      return await this.withTimeout(
        signal,
        this.fileTimeoutMs,
        async (attemptSignal) => {
          const response = await this.transport(url, {
            method,
            signal: attemptSignal,
            body,
            credentials: "omit",
            redirect: "error",
            referrerPolicy: "no-referrer",
            cache: "no-store",
            headers:
              method === "PUT" ? { "Content-Type": "application/pdf" } : {},
          });
          if (!response.ok || response.redirected)
            throw new OidcError("file_transfer_failed");
          return await response.arrayBuffer();
        },
        "file_transfer_failed",
      );
    } catch {
      throw new OidcError("file_transfer_failed");
    }
  }
}
