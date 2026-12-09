import { Binding, OidcError } from "./types";
import {
  credentialRealm,
  LoginManager,
  LoginRecord,
  OidcCredentialStore,
} from "./credential-store";
import { StateDatabase } from "./state-store";
import { callbackReceiptCsp, renderCallbackReceipt } from "./callback-receipt";
import type { LoopbackCallbackResult } from "./callback-receipt";

type CallbackRequest = {
  method: string;
  path: string;
  queryString: string;
  httpVersion: string;
  getHeader(name: string): string;
};
type CallbackResponse = {
  setStatusLine(version: string, status: number, reason: string): void;
  setHeader(name: string, value: string, merge: boolean): void;
  write(text: string): void;
};
type Server = {
  identity: {
    primaryPort: number;
    setPrimary(scheme: string, host: string, port: number): void;
  };
  start(port: number): void;
  stop(callback: () => void): void;
  registerPrefixHandler(
    path: string,
    callback: (request: CallbackRequest, response: CallbackResponse) => void,
  ): void;
};
type WindowsPathType = "directory" | "regular" | "missing" | "uninspectable";
type WindowsPathProbe = {
  type(path: string): WindowsPathType;
  close(): void;
};
export interface HostPlatform {
  loginManager: LoginManager;
  createLogin(
    origin: string,
    realm: string,
    username: string,
    password: string,
  ): LoginRecord;
  createServer(): Server;
  createDatabase(path: string): StateDatabase;
  isSymlink(path: string): boolean;
  openWindowsPathProbe?(): WindowsPathProbe | undefined;
}
declare const oidcHostPlatform: HostPlatform;
const taskDirectory =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const windowsDevice =
  /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]|conin\$|conout\$) *(?:\.|$)/i;

function validTemporaryLeaf(filename: string): boolean {
  if (
    !filename ||
    filename === "." ||
    filename === ".." ||
    /[\\/:]/.test(filename) ||
    filename.includes("\0")
  )
    return false;
  if (!Zotero.isWin) return true;
  if (/[<>"|?*]|[ .]$/.test(filename) || windowsDevice.test(filename))
    return false;
  for (let i = 0; i < filename.length; i++)
    if (filename.charCodeAt(i) < 32) return false;
  return true;
}

type AcceptCallback = (params: URLSearchParams) => LoopbackCallbackResult;

function classifyCallback(
  request: CallbackRequest,
  path: string,
  host: string,
  accept: AcceptCallback,
): LoopbackCallbackResult {
  try {
    if (
      request.method !== "GET" ||
      request.path !== path ||
      request.getHeader("Host") !== host
    )
      return "invalid";

    const params = new URLSearchParams(request.queryString);
    const names = new Set<string>();
    for (const name of params.keys()) {
      if (names.has(name)) return "invalid";
      names.add(name);
    }

    // Only the protocol owner can attest that a callback is trusted.
    const result = accept(params);
    if (result === "received" || result === "denied" || result === "failed")
      return result;
  } catch {
    /* A missing Host header or callback exception gets the same generic receipt. */
  }
  return "invalid";
}

export type LoopbackListener = {
  redirectUri: string;
  close: () => Promise<void>;
};
export class OidcHostAdapter {
  readonly root = PathUtils.join(
    Zotero.DataDirectory.dir,
    "immersivetranslate",
  );
  readonly downloads = PathUtils.join(this.root, "oidc-downloads");
  readonly credentials = new OidcCredentialStore(
    oidcHostPlatform.loginManager,
    (binding: Binding, password) =>
      oidcHostPlatform.createLogin(
        new URL(binding.issuer).origin,
        credentialRealm(binding),
        binding.sub,
        password,
      ),
  );

  async database(): Promise<StateDatabase> {
    const path = PathUtils.join(this.root, "oidc-v1.sqlite");
    if (Zotero.isWin)
      return this.withWindowsProbe(async (probe) => {
        await this.ensureWindowsDirectory(probe, this.root);
        this.requireWindowsDirectory(probe, this.root);
        // SQLite may inspect recovery files when opening the database.
        for (const candidate of [
          path,
          `${path}-journal`,
          `${path}-wal`,
          `${path}-shm`,
        ]) {
          const type = probe.type(candidate);
          if (type !== "missing" && type !== "regular")
            throw new OidcError("temporary_path_invalid");
        }
        return oidcHostPlatform.createDatabase(path);
      });
    if (oidcHostPlatform.isSymlink(this.root))
      throw new OidcError("temporary_path_invalid");
    await IOUtils.makeDirectory(this.root, {
      createAncestors: false,
      ignoreExisting: true,
    });
    return oidcHostPlatform.createDatabase(path);
  }
  async cleanStartupDownloads(): Promise<void> {
    if (Zotero.isWin) {
      try {
        await this.withWindowsProbe(async (probe) => {
          if (this.windowsPathType(probe, this.downloads) === "directory")
            await this.cleanDownloadEntries(probe);
        });
      } catch {
        /* An uninspectable or inaccessible cache must not block startup. */
      }
      return;
    }
    try {
      await this.ensureUnixDownloads();
      await this.cleanDownloadEntries();
    } catch {
      /* Historical cleanup is best effort, including an inaccessible cache. */
    }
  }
  private async withWindowsProbe<T>(
    use: (probe: WindowsPathProbe) => T | Promise<T>,
  ): Promise<T> {
    const probe = oidcHostPlatform.openWindowsPathProbe?.();
    if (!probe) throw new OidcError("temporary_path_invalid");
    try {
      return await use(probe);
    } finally {
      probe.close();
    }
  }
  private windowsPathType(
    probe: WindowsPathProbe,
    path: string,
  ): WindowsPathType {
    // PathUtils can represent a drive root as C:, which Win32 treats as drive-relative.
    if (/^[a-z]:$/i.test(path)) return probe.type(`${path}\\`);
    if (!PathUtils.isAbsolute(path))
      throw new OidcError("temporary_path_invalid");
    const parent = PathUtils.parent(path);
    if (parent) {
      const type = this.windowsPathType(probe, parent);
      if (type === "missing") return type;
      if (type !== "directory") throw new OidcError("temporary_path_invalid");
    }
    // GetFileAttributesW follows intermediate components. Check in order from
    // the volume root and stop at the first non-directory. This is a snapshot,
    // not a lock against replacements between checks and path-based host I/O.
    return probe.type(path);
  }
  private requireWindowsDirectory(
    probe: WindowsPathProbe,
    directory: string,
  ): void {
    if (this.windowsPathType(probe, directory) !== "directory")
      throw new OidcError("temporary_path_invalid");
  }
  private async ensureWindowsDirectory(
    probe: WindowsPathProbe,
    directory: string,
    valid?: () => void,
  ): Promise<void> {
    const parent = PathUtils.parent(directory);
    if (!parent) throw new OidcError("temporary_path_invalid");
    this.requireWindowsDirectory(probe, parent);
    const type = probe.type(directory);
    if (type === "directory") return;
    if (type !== "missing") throw new OidcError("temporary_path_invalid");
    valid?.();
    // Another normal delivery may concurrently create the shared cache.
    try {
      await IOUtils.makeDirectory(directory, {
        createAncestors: false,
        ignoreExisting: false,
        permissions: 0o700,
      });
    } catch (error) {
      // If creation lost a race, accept only a now-confirmed plain directory.
      if (this.windowsPathType(probe, directory) !== "directory") throw error;
    }
  }
  private async unixStartupPathType(path: string): Promise<string | undefined> {
    if (!oidcHostPlatform.isSymlink(path))
      return (await IOUtils.stat(path)).type;
    return undefined;
  }
  private async cleanDownloadEntries(probe?: WindowsPathProbe): Promise<void> {
    for (const directory of await IOUtils.getChildren(this.downloads)) {
      const leaf = PathUtils.filename(directory);
      if (
        !taskDirectory.test(leaf) ||
        PathUtils.join(this.downloads, leaf) !== directory
      )
        continue;
      if (probe) await this.cleanDownloadDirectory(directory, probe);
      else {
        try {
          await this.cleanDownloadDirectory(directory);
        } catch {
          /* Leave this residue alone and continue with other directories. */
        }
      }
    }
  }
  private async cleanDownloadDirectory(
    directory: string,
    probe?: WindowsPathProbe,
  ): Promise<void> {
    const directoryType = probe
      ? this.windowsPathType(probe, directory)
      : await this.unixStartupPathType(directory);
    if (directoryType !== "directory") return;
    for (const file of await IOUtils.getChildren(directory)) {
      const leaf = PathUtils.filename(file);
      if (
        !/_(dual|translation)\.pdf$/.test(leaf) ||
        !validTemporaryLeaf(leaf) ||
        PathUtils.join(directory, leaf) !== file
      )
        continue;
      const fileType = probe
        ? this.windowsPathType(probe, file)
        : await this.unixStartupPathType(file);
      if (fileType === "regular")
        await IOUtils.remove(file, { recursive: false });
    }
    // Unknown files and links are deliberately retained; never recursively delete.
    await this.removeEmptyTemporaryDirectory(directory, probe);
  }
  private assertUnixTemporaryLocation(directory?: string, path?: string): void {
    if (
      oidcHostPlatform.isSymlink(this.root) ||
      oidcHostPlatform.isSymlink(this.downloads) ||
      (directory !== undefined && oidcHostPlatform.isSymlink(directory)) ||
      (path !== undefined && oidcHostPlatform.isSymlink(path))
    ) {
      throw new OidcError("temporary_path_invalid");
    }
  }
  private async ensureUnixDownloads(valid?: () => void): Promise<void> {
    this.assertUnixTemporaryLocation();
    if (await IOUtils.exists(this.downloads)) return;
    this.assertUnixTemporaryLocation();
    valid?.();
    await IOUtils.makeDirectory(this.downloads, {
      createAncestors: false,
      ignoreExisting: true,
      permissions: 0o700,
    });
  }
  async writeTemporary(
    filename: string,
    bytes: Uint8Array,
    valid: () => void,
  ): Promise<string> {
    // PathUtils.filename takes an absolute path, not an untrusted leaf.
    if (!validTemporaryLeaf(filename)) throw new OidcError("filename_invalid");
    return Zotero.isWin
      ? this.withWindowsProbe((probe) =>
          this.writeTemporaryFile(filename, bytes, valid, probe),
        )
      : this.writeTemporaryFile(filename, bytes, valid);
  }
  private async writeTemporaryFile(
    filename: string,
    bytes: Uint8Array,
    valid: () => void,
    probe?: WindowsPathProbe,
  ): Promise<string> {
    // Own a directory per attempt, not the stable task directory: a failed
    // write can be rolled back without inspecting or reusing another output.
    const directory = PathUtils.join(this.downloads, crypto.randomUUID());
    const path = PathUtils.join(directory, filename);
    if (probe) {
      await this.ensureWindowsDirectory(probe, this.downloads, valid);
      this.requireWindowsDirectory(probe, this.downloads);
      if (probe.type(directory) !== "missing")
        throw new OidcError("temporary_path_invalid");
    } else {
      await this.ensureUnixDownloads(valid);
      this.assertUnixTemporaryLocation(directory);
    }
    valid();
    await IOUtils.makeDirectory(directory, {
      createAncestors: false,
      ignoreExisting: false,
      permissions: 0o700,
    });
    let startedWrite = false;
    try {
      if (probe) {
        this.requireWindowsDirectory(probe, directory);
        if (probe.type(path) !== "missing")
          throw new OidcError("temporary_path_invalid");
      } else this.assertUnixTemporaryLocation(directory, path);
      valid();
      startedWrite = true;
      await IOUtils.write(path, bytes, { mode: "create" });
      valid();
      return path;
    } catch (error) {
      // An exclusive-open collision is not our file, even in our directory.
      const conflict =
        !!error &&
        typeof error === "object" &&
        "name" in error &&
        error.name === "NoModificationAllowedError";
      try {
        if (startedWrite && !conflict)
          await this.removeTemporaryFile(directory, path, probe);
        else await this.removeEmptyTemporaryDirectory(directory, probe);
      } catch {
        /* Preserve the original error; startup can reclaim owned leftovers. */
      }
      throw error;
    }
  }
  private async removeEmptyTemporaryDirectory(
    directory: string,
    probe?: WindowsPathProbe,
  ): Promise<void> {
    if (probe) {
      const type = this.windowsPathType(probe, directory);
      if (type === "missing") return;
      if (type !== "directory") throw new OidcError("temporary_path_invalid");
    } else this.assertUnixTemporaryLocation(directory);
    if ((await IOUtils.getChildren(directory, { ignoreAbsent: true })).length)
      return;
    if (probe) this.requireWindowsDirectory(probe, directory);
    else this.assertUnixTemporaryLocation(directory);
    await IOUtils.remove(directory, { recursive: false, ignoreAbsent: true });
  }
  private temporaryParent(path: string): string {
    if (!PathUtils.isAbsolute(path))
      throw new OidcError("temporary_path_invalid");
    const parent = PathUtils.parent(path);
    if (
      !parent ||
      PathUtils.parent(parent) !== this.downloads ||
      !taskDirectory.test(PathUtils.filename(parent))
    )
      throw new OidcError("temporary_path_invalid");
    const leaf = PathUtils.filename(path);
    if (!validTemporaryLeaf(leaf) || PathUtils.join(parent, leaf) !== path)
      throw new OidcError("temporary_path_invalid");
    return parent;
  }
  async withTemporaryFile<T>(path: string, use: () => Promise<T>): Promise<T> {
    const parent = this.temporaryParent(path);
    if (Zotero.isWin)
      return this.withWindowsProbe((probe) => {
        if (this.windowsPathType(probe, path) !== "regular")
          throw new OidcError("temporary_path_invalid");
        return use();
      });
    this.assertUnixTemporaryLocation(parent, path);
    if ((await IOUtils.stat(path)).type !== "regular")
      throw new OidcError("temporary_path_invalid");
    this.assertUnixTemporaryLocation(parent, path);
    return use();
  }
  async removeTemporary(path: string): Promise<void> {
    const parent = this.temporaryParent(path);
    return Zotero.isWin
      ? this.withWindowsProbe((probe) =>
          this.removeTemporaryFile(parent, path, probe),
        )
      : this.removeTemporaryFile(parent, path);
  }
  private async removeTemporaryFile(
    parent: string,
    path: string,
    probe?: WindowsPathProbe,
  ): Promise<void> {
    if (probe) {
      const type = this.windowsPathType(probe, path);
      if (type === "regular") await IOUtils.remove(path, { recursive: false });
      else if (type !== "missing")
        throw new OidcError("temporary_path_invalid");
    } else {
      this.assertUnixTemporaryLocation(parent, path);
      if (await IOUtils.exists(path)) {
        if ((await IOUtils.stat(path)).type !== "regular")
          throw new OidcError("temporary_path_invalid");
        this.assertUnixTemporaryLocation(parent, path);
        await IOUtils.remove(path, { recursive: false });
      }
    }
    // The PDF is gone (or was already absent). Directory housekeeping is
    // best effort; startup can reclaim a leftover attempt directory.
    try {
      await this.removeEmptyTemporaryDirectory(parent, probe);
    } catch {
      /* Do not report a retained PDF for a directory-only failure. */
    }
  }
  openBrowser(url: URL): void {
    Zotero.launchURL(url.href);
  }
  async listen(
    callbackPath: string,
    accept: AcceptCallback,
  ): Promise<LoopbackListener> {
    const server = oidcHostPlatform.createServer();
    let started = false;
    let closePromise: Promise<void> | undefined;
    const close = () => {
      // Promise.withResolvers is unavailable on firefox115.
      if (!closePromise)
        closePromise = started
          ? new Promise<void>((resolve) => server.stop(resolve))
          : Promise.resolve();
      return closePromise;
    };
    try {
      server.start(-1);
      started = true;
      const port = server.identity.primaryPort;
      server.identity.setPrimary("http", "127.0.0.1", port);
      const host = `127.0.0.1:${port}`;
      const locale = Zotero.locale;
      server.registerPrefixHandler("/", (request, response) => {
        const result = classifyCallback(request, callbackPath, host, accept);
        // A trusted delivery may be a denial or server error, not a completed sign-in.
        const trusted = result !== "invalid";
        response.setStatusLine(
          request.httpVersion,
          trusted ? 200 : 400,
          trusted ? "OK" : "Bad Request",
        );
        response.setHeader("Cache-Control", "no-store", false);
        response.setHeader("Referrer-Policy", "no-referrer", false);
        response.setHeader("Content-Type", "text/html; charset=utf-8", false);
        response.setHeader("X-Content-Type-Options", "nosniff", false);
        response.setHeader(
          "Content-Security-Policy",
          callbackReceiptCsp,
          false,
        );
        // Gecko httpd writes a byte string, not a UTF-16 JavaScript string.
        const page = new TextEncoder().encode(
          renderCallbackReceipt(result, locale),
        );
        response.write(String.fromCharCode(...page));
      });
      return { redirectUri: `http://${host}${callbackPath}`, close };
    } catch {
      await close();
      throw new OidcError("loopback_unavailable");
    }
  }
}
