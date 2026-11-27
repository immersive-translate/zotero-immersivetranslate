import { Binding, Lease, OidcError, sameBinding, classification } from "./types";
import { OidcCredentialStore, RefreshCredential } from "./credential-store";
import { OidcStateStore } from "./state-store";

type Membership = Readonly<{ tier: "none"; expiresAt: null } | { tier: "pro" | "max"; expiresAt: string | null }>;
export type SessionProfile = Readonly<{ displayName?: string; maskedEmail?: string; picture?: string; membership?: Membership }>;

/** Whole-millisecond timestamp of a valid, not-yet-expired UTC instant. */
export function futureMembershipExpiry(value: string): number | undefined {
  const match = /^(\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d{1,7}))?Z$/.exec(value);
  if (!match) return;
  const [, seconds, fraction = ""] = match;
  // Parse only ISO millisecond precision, then account for finer decimals separately.
  const millis = Date.parse(`${seconds}.${fraction.slice(0, 3).padEnd(3, "0")}Z`);
  const now = Date.now();
  if ((millis > now || (millis === now && /[1-9]/.test(fraction.slice(3))))
    && new Date(millis).toISOString().slice(0, 19) === seconds) return millis;
}
export type SessionTokens = {
  accessToken: string; refreshToken: string; nonce: string; sub: string;
  profile?: SessionProfile;
  // Unlike an ID-token-only refresh, a checked UserInfo can explicitly leave membership unknown.
  userInfoChecked?: true;
  // Bound to verified discovery metadata, not to the access token from this grant.
  readProfile?: (accessToken: string, sub: string, signal: AbortSignal) => Promise<SessionProfile | undefined>;
};
export interface OidcProtocol {
  login(signal: AbortSignal): Promise<SessionTokens>;
  refresh(binding: Binding, credential: RefreshCredential, signal: AbortSignal): Promise<SessionTokens>;
  revoke(refreshToken: string, signal: AbortSignal): Promise<void>;
  cancel(): Promise<void>;
}
export type SessionStatus = "NeedsLogin" | "SigningIn" | "CommittingSignIn" | "Restoring" | "Ready" | "Disposed";

/** Sole issuer of generations. Persistence pointers never establish identity. */
export class OidcSessionOwner {
  private generation = 0;
  private controller = new AbortController();
  private binding: Binding | undefined;
  private recoveryBinding: Binding | undefined;
  private currentAccessToken: string | undefined;
  private currentProfile: SessionProfile | undefined;
  private readProfile: SessionTokens["readProfile"];
  private profileWork: { controller: AbortController; done: Promise<void> } | undefined;
  private refreshWork: Promise<void> | undefined;
  private work = new Set<Promise<unknown>>();
  private disposal: Promise<void> | undefined;
  status: SessionStatus = "NeedsLogin";
  error: string | null = null;
  onChanged: () => void = () => undefined;
  onProfileChanged: () => void = () => undefined;
  onReady: () => Promise<void> = async () => undefined;

  constructor(private configuration: Omit<Binding, "sub">, private store: OidcStateStore, private credentials: OidcCredentialStore, private protocol: OidcProtocol) {}
  private changed(): number {
    this.currentProfile = undefined;
    this.readProfile = undefined;
    this.generation++; this.controller.abort(); this.controller = new AbortController();
    this.currentAccessToken = undefined; this.binding = undefined; this.refreshWork = undefined;
    this.status = "NeedsLogin"; this.cancelProfileRefresh(); this.onChanged();
    return this.generation;
  }
  private checkGeneration(generation: number): void {
    if (generation !== this.generation || this.status === "Disposed") throw new OidcError("stale_session");
  }
  capture(): Lease {
    if (this.status !== "Ready" || !this.binding || this.currentAccessToken === undefined) throw new OidcError("login_required");
    return { generation: this.generation, binding: { ...this.binding }, signal: this.controller.signal };
  }
  assert(lease: Lease): void {
    this.checkGeneration(lease.generation);
    if (!this.binding || !sameBinding(this.binding, lease.binding) || lease.signal.aborted || this.status !== "Ready") throw new OidcError("stale_session");
  }
  accessToken(lease: Lease): string { this.assert(lease); return this.currentAccessToken!; }
  get profile(): SessionProfile | undefined {
    if (this.status !== "Ready") return;
    const membership = this.currentProfile?.membership;
    if (membership && membership.expiresAt !== null && futureMembershipExpiry(membership.expiresAt) === undefined) this.mergeProfile(undefined);
    return this.currentProfile;
  }

  private mergeProfile(profile: SessionProfile | undefined, source: "idToken" | "userInfo" = "idToken"): boolean {
    const previous = this.currentProfile;
    const displayName = profile?.displayName ?? previous?.displayName;
    const maskedEmail = profile?.maskedEmail ?? previous?.maskedEmail;
    const picture = profile?.picture ?? previous?.picture;
    let membership = (source === "userInfo" ? profile : previous)?.membership;
    if (membership && membership.expiresAt !== null && futureMembershipExpiry(membership.expiresAt) === undefined) membership = undefined;
    const previousMembership = previous?.membership;
    const sameMembership = membership?.tier === previousMembership?.tier && membership?.expiresAt === previousMembership?.expiresAt;
    if (sameMembership && displayName === previous?.displayName && maskedEmail === previous?.maskedEmail && picture === previous?.picture) return false;
    if (membership) membership = sameMembership && previousMembership ? previousMembership : Object.freeze({ ...membership });
    this.currentProfile = displayName || maskedEmail || picture || membership ? Object.freeze({
      ...(displayName ? { displayName } : {}),
      ...(maskedEmail ? { maskedEmail } : {}),
      ...(picture ? { picture } : {}),
      ...(membership ? { membership } : {}),
    }) : undefined;
    return true;
  }
  private notifyProfileChanged(): void {
    try { this.onProfileChanged(); } catch { /* An optional display update cannot affect authentication. */ }
  }
  private cancelProfileRefresh(): void {
    const work = this.profileWork;
    this.profileWork = undefined;
    work?.controller.abort();
  }

  /** Optional UserInfo read, shared by initial hydration and account-pane entries. */
  refreshProfile(): Promise<void> {
    const read = this.readProfile;
    if (this.status !== "Ready" || !read) return Promise.resolve();
    if (this.profileWork) return this.profileWork.done;
    const controller = new AbortController();
    const done = Promise.resolve().then(async () => {
      if (controller.signal.aborted) return;
      try {
        const profile = await read(this.currentAccessToken!, this.binding!.sub, controller.signal);
        if (!controller.signal.aborted && this.mergeProfile(profile, "userInfo")) this.notifyProfileChanged();
      } catch { /* Keep the cached profile when the optional read fails. */ }
      finally {
        if (this.profileWork?.controller === controller) this.profileWork = undefined;
      }
    });
    this.profileWork = { controller, done };
    return this.register(done);
  }

  private async ready(binding: Binding, tokens: SessionTokens, generation: number): Promise<void> {
    this.binding = binding; this.recoveryBinding = binding; this.currentAccessToken = tokens.accessToken;
    this.currentProfile = undefined; this.readProfile = tokens.readProfile;
    this.cancelProfileRefresh();
    this.mergeProfile(tokens.profile, tokens.userInfoChecked ? "userInfo" : "idToken");
    this.status = "Ready"; this.error = null;
    const recovery = this.onReady();
    // Required UserInfo on an ID-token-less refresh already supplied this profile.
    if (generation === this.generation && !tokens.userInfoChecked) void this.refreshProfile();
    await recovery;
    this.onChanged();
  }
  private register<T>(promise: Promise<T>): Promise<T> {
    this.work.add(promise);
    void promise.finally(() => this.work.delete(promise)).catch(() => undefined);
    return promise;
  }
  private needsLogin(error: unknown, generation: number): void {
    if (generation !== this.generation) return;
    this.changed(); this.error = classification(error); this.onChanged();
  }
  async startup(): Promise<void> {
    const generation = this.generation;
    try {
      const binding = await this.store.activeBinding(); this.checkGeneration(generation);
      if (!binding) return;
      this.recoveryBinding = binding;
      if (binding.environment !== this.configuration.environment || binding.issuer !== this.configuration.issuer || binding.clientId !== this.configuration.clientId) throw new OidcError("credential_binding_mismatch");
      const credential = this.credentials.read(binding);
      if (!credential) throw new OidcError("credential_missing");
      this.status = "Restoring"; this.onChanged();
      const tokens = await this.register(this.protocol.refresh(binding, credential, this.controller.signal));
      this.checkGeneration(generation);
      if (tokens.sub !== binding.sub) throw new OidcError("subject_mismatch");
      await this.credentials.save(binding, { v: 1, refreshToken: tokens.refreshToken, nonce: credential.nonce }, () => this.checkGeneration(generation));
      this.checkGeneration(generation);
      await this.ready(binding, tokens, generation);
    } catch (error) { this.needsLogin(error, generation); }
  }
  login(): Promise<void> {
    if (this.disposal) return Promise.reject(new OidcError("session_disposed"));
    const generation = this.changed(); this.status = "SigningIn"; this.error = null; this.onChanged();
    return this.register((async () => {
      try {
        await this.protocol.cancel(); this.checkGeneration(generation);
        await this.store.retryStorage(); this.checkGeneration(generation);
        await this.store.setBinding(null, () => this.checkGeneration(generation));
        this.checkGeneration(generation);
        this.recoveryBinding = undefined;
        const tokens = await this.protocol.login(this.controller.signal); this.checkGeneration(generation);
        const binding = { ...this.configuration, sub: tokens.sub };
        await this.credentials.save(binding, { v: 1, refreshToken: tokens.refreshToken, nonce: tokens.nonce }, () => this.checkGeneration(generation));
        this.checkGeneration(generation);
        // The SQLite commit cannot be cancelled after its last generation check.
        // Withdraw Cancel synchronously before submitting the recovery pointer.
        this.status = "CommittingSignIn"; this.onChanged();
        await this.store.setBinding(binding, () => this.checkGeneration(generation));
        this.checkGeneration(generation);
        await this.ready(binding, tokens, generation);
      } catch (error) { this.needsLogin(error, generation); throw new OidcError(classification(error)); }
    })());
  }
  refresh(lease: Lease, rejectedToken: string): Promise<void> {
    this.assert(lease);
    // A concurrent request with the previous token shares the already-completed refresh.
    if (this.currentAccessToken !== rejectedToken) return Promise.resolve();
    if (this.refreshWork) return this.refreshWork;
    const generation = lease.generation;
    const work = (async () => {
      let profileChanged = false;
      try {
        const credential = this.credentials.read(lease.binding);
        if (!credential) throw new OidcError("credential_missing");
        const tokens = await this.protocol.refresh(lease.binding, credential, lease.signal); this.assert(lease);
        if (tokens.sub !== lease.binding.sub) throw new OidcError("subject_mismatch");
        await this.credentials.save(lease.binding, { v: 1, refreshToken: tokens.refreshToken, nonce: credential.nonce }, () => this.assert(lease));
        this.assert(lease);
        const replaced = this.currentAccessToken !== tokens.accessToken;
        this.currentAccessToken = tokens.accessToken;
        this.readProfile = tokens.readProfile;
        profileChanged = this.mergeProfile(tokens.profile, tokens.userInfoChecked ? "userInfo" : "idToken");
        if (replaced || tokens.userInfoChecked) this.cancelProfileRefresh();
      } catch (error) { this.needsLogin(error, generation); throw new OidcError("login_required"); }
      if (profileChanged) this.notifyProfileChanged();
    })();
    this.refreshWork = work;
    this.register(work);
    void work.finally(() => { if (this.refreshWork === work) this.refreshWork = undefined; }).catch(() => undefined);
    return work;
  }
  logout(): Promise<void> {
    const previous = this.binding || this.recoveryBinding;
    const generation = this.changed(); this.error = null;
    let refreshToken: string | undefined;
    try { if (previous) refreshToken = this.credentials.read(previous)?.refreshToken; } catch { /* Still clear the recovery pointer and attempt exact deletion. */ }
    return this.register((async () => {
      let pointerCleared = false;
      let deletionFailed = false;
      try { await this.store.setBinding(null, () => this.checkGeneration(generation)); pointerCleared = true; }
      catch { this.error = "logout_not_persisted"; }
      // Independent effects: a failed SQLite commit must not skip LoginManager deletion.
      if (previous) {
        try { await this.credentials.remove(previous, () => this.checkGeneration(generation)); }
        catch { deletionFailed = true; }
      }
      this.checkGeneration(generation);
      if (pointerCleared) this.error = deletionFailed ? "logout_residual_credential" : null;
      if (pointerCleared && !deletionFailed) this.recoveryBinding = undefined;
      if (refreshToken) {
        try { await this.protocol.revoke(refreshToken, this.controller.signal); }
        catch { if (!this.error) this.error = "logout_revocation_unconfirmed"; }
      }
      this.onChanged();
    })());
  }
  cancelLogin(): Promise<void> {
    if (this.status !== "SigningIn") return Promise.reject(new OidcError("stale_session"));
    this.changed();
    return this.protocol.cancel();
  }
  dispose(): Promise<void> {
    if (this.disposal) return this.disposal;
    this.changed(); this.status = "Disposed";
    this.disposal = (async () => { await this.protocol.cancel(); await Promise.allSettled(Array.from(this.work)); await this.credentials.settled(); })();
    return this.disposal;
  }
}
