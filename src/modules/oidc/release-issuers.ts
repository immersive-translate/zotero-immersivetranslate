// Selected by build mode, never by a management export or user preference.
export const releaseIssuers = {
  production: "https://auth.funstory.ai/oidc",
  test: "https://test-auth.funstory.ai/oidc",
} as const;
