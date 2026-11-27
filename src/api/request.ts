import { engine } from "../modules/oidc/engine";

/** Only the six original resource paths pass through the authenticated client. */
export function request<T>({ url, method = "GET", body, params }: {
  url: string; method?: "GET" | "POST"; body?: unknown; params?: Record<string, string | number>;
}): Promise<T> {
  // The API's existing typed consumers define their DTOs; the engine validates its own wire.
  return engine().api.request(url, method, body, params) as Promise<T>;
}
