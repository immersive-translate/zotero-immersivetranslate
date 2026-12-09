import { Binding, OidcError } from "./types";

export type RefreshCredential = { v: 1; refreshToken: string; nonce: string };
export interface LoginRecord {
  origin: string;
  formActionOrigin: string | null;
  httpRealm: string;
  username: string;
  password: string;
}
export interface LoginManager {
  findLogins(
    origin: string,
    formActionOrigin: string | null,
    realm: string,
  ): LoginRecord[];
  addLoginAsync(login: LoginRecord): Promise<unknown>;
  modifyLogin(oldLogin: LoginRecord, newLogin: LoginRecord): void;
  removeLogin(login: LoginRecord): void;
}
export function credentialRealm(binding: Binding): string {
  return JSON.stringify([
    "imt-zotero-oidc",
    1,
    binding.environment,
    binding.issuer,
    binding.clientId,
  ]);
}
export class OidcCredentialStore {
  private tail: Promise<unknown> = Promise.resolve();
  constructor(
    private manager: LoginManager,
    private create: (binding: Binding, password: string) => LoginRecord,
  ) {}

  private matches(binding: Binding): LoginRecord[] {
    return this.manager
      .findLogins(
        new URL(binding.issuer).origin,
        null,
        credentialRealm(binding),
      )
      .filter(
        (login) =>
          login.origin === new URL(binding.issuer).origin &&
          login.formActionOrigin === null &&
          login.httpRealm === credentialRealm(binding) &&
          login.username === binding.sub,
      );
  }
  read(binding: Binding): RefreshCredential | null {
    try {
      const matches = this.matches(binding);
      if (!matches.length) return null;
      if (matches.length !== 1) throw new OidcError("credential_invalid");
      const value: unknown = JSON.parse(matches[0].password);
      if (
        !value ||
        typeof value !== "object" ||
        Array.isArray(value) ||
        Object.keys(value).sort().join() !== "nonce,refreshToken,v" ||
        !("v" in value) ||
        value.v !== 1 ||
        !("refreshToken" in value) ||
        typeof value.refreshToken !== "string" ||
        !value.refreshToken ||
        !("nonce" in value) ||
        typeof value.nonce !== "string" ||
        !value.nonce
      )
        throw new OidcError("credential_invalid");
      return { v: 1, refreshToken: value.refreshToken, nonce: value.nonce };
    } catch {
      throw new OidcError("credential_unavailable");
    }
  }
  private enqueue(work: () => Promise<void>): Promise<void> {
    const result = this.tail.then(work);
    this.tail = result.catch(() => undefined);
    return result;
  }
  save(
    binding: Binding,
    credential: RefreshCredential,
    valid: () => void,
  ): Promise<void> {
    valid();
    return this.enqueue(async () => {
      valid();
      try {
        const matches = this.matches(binding);
        if (matches.length > 1) throw new OidcError("credential_invalid");
        const next = this.create(binding, JSON.stringify(credential));
        valid();
        if (matches.length) this.manager.modifyLogin(matches[0], next);
        else await this.manager.addLoginAsync(next);
      } catch {
        throw new OidcError("credential_write_failed");
      }
      // Host acceptance is not a durable flush. Never invoke private/global flush APIs.
      valid();
    });
  }
  remove(binding: Binding, valid: () => void): Promise<void> {
    valid();
    return this.enqueue(async () => {
      valid();
      try {
        for (const login of this.matches(binding)) {
          valid();
          this.manager.removeLogin(login);
        }
      } catch {
        throw new OidcError("credential_delete_failed");
      }
      valid();
    });
  }
  async settled(): Promise<void> {
    await this.tail;
  }
}
