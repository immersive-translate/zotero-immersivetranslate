import { Lease, OidcError } from "./types";

export interface ApiSession { capture(): Lease; assert(lease: Lease): void; accessToken(lease: Lease): string; refresh(lease: Lease, rejectedToken: string): Promise<void> }
export type FetchTransport = (url: string, init: RequestInit) => Promise<Response>;
export function httpsUrl(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new OidcError("file_transport_configuration"); }
  if (url.protocol !== "https:" || url.username || url.password || url.hash) throw new OidcError("file_transport_configuration");
  return url;
}
export class ZoteroApiClient {
  constructor(private base: string, private session: ApiSession, private transport: FetchTransport = (url, init) => fetch(url, init)) {
    const url = httpsUrl(base);
    if (url.search || !url.pathname.endsWith("/zotero")) throw new OidcError("api_configuration_invalid");
  }
  async request(path: string, method: "GET" | "POST", body?: unknown, params?: Record<string, string | number>, captured?: Lease): Promise<unknown> {
    if (!(path === "/pdf-upload-url" || path === "/pdf-count" || path === "/backend-babel-pdf" || path === "/pdf/record-list" || /^\/pdf\/[^/]+\/(process|temp-url)$/.test(path))) throw new OidcError("api_path_invalid");
    const expected = path === "/pdf-count" || path === "/backend-babel-pdf" ? "POST" : "GET";
    if (method !== expected) throw new OidcError("api_method_invalid");
    const lease = captured || this.session.capture();
    const url = new URL(this.base + path);
    for (const [key, value] of Object.entries(params || {})) url.searchParams.set(key, String(value));
    for (let attempt = 0; attempt < 2; attempt++) {
      this.session.assert(lease);
      const token = this.session.accessToken(lease);
      let response: Response;
      try {
        response = await this.transport(url.href, { method, body: body === undefined ? undefined : JSON.stringify(body), signal: lease.signal,
          credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store",
          headers: { "X-IMT-Auth-Type": "oidc", Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) } });
      } catch { throw new OidcError("business_response_unknown"); }
      this.session.assert(lease);
      let data: unknown;
      try { data = await response.json(); } catch { throw new OidcError("business_response_invalid"); }
      this.session.assert(lease);
      const error = data && typeof data === "object" && "error" in data ? data.error : undefined;
      const guard = data && typeof data === "object" && Object.keys(data).length === 1;
      if (guard && response.status === 401 && error === "zotero_oidc_invalid_token") {
        if (attempt) throw new OidcError("guard_invalid_token");
        await this.session.refresh(lease, token); this.session.assert(lease); continue;
      }
      if (guard && response.status === 403 && error === "zotero_oidc_forbidden") throw new OidcError("guard_forbidden");
      if (guard && response.status === 503 && error === "zotero_oidc_unavailable") throw new OidcError("guard_unavailable");
      if (!response.ok) throw new OidcError("business_rejected");
      // PDF progress is returned directly by its controller, but its DTO also
      // carries { code, data }. An HTTP 200 can still mean missing progress (-2).
      if (!data || typeof data !== "object" || !("code" in data) || data.code !== 0 || !("data" in data)) throw new OidcError("business_rejected");
      return data.data;
    }
    throw new OidcError("guard_invalid_token");
  }
  async file(url: string, method: "GET" | "PUT", signal: AbortSignal, body?: BodyInit): Promise<ArrayBuffer> {
    httpsUrl(url); // Check before invoking transport; never log the URL or its exception.
    let response: Response;
    try {
      response = await this.transport(url, { method, signal, body, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store", headers: method === "PUT" ? { "Content-Type": "application/pdf" } : {} });
      if (!response.ok || response.redirected) throw new OidcError("file_transfer_failed");
      return await response.arrayBuffer();
    } catch { throw new OidcError("file_transfer_failed"); }
  }
}
