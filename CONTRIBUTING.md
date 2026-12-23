# Contributing to Zotero BabelDOC

Thank you for your interest in contributing to the Zotero BabelDOC plugin! This document provides guidelines and instructions for contributing to this project.

## Development Setup

### Prerequisites

- Install a beta version of Zotero: https://www.zotero.org/support/beta_builds
- [Node.js](https://nodejs.org/) 22.13 or later
- [Git](https://git-scm.com/)

### Setting Up the Development Environment

1. Fork and clone the repository:

   ```
   git clone https://github.com/YOUR-USERNAME/zotero-immersivetranslate.git
   cd zotero-immersivetranslate
   ```

2. Copy the environment variable file. Modify the commands that starts your installation of the beta Zotero.

   > Leave `ZOTERO_PLUGIN_PROFILE_PATH` and `ZOTERO_PLUGIN_DATA_DIR` unset for `pnpm start`. Scaffold uses its private `.scaffold/profile` and `.scaffold/data` and loads the plugin at startup. Do not point this command at your ordinary profile or library.
   > For a custom isolated profile, build a test XPI as described below, then install it from Zotero's plugin manager. Do not use a temporary install to take over a running engine.

   ```
    cp .env.example .env
    vim .env
   ```

   You may need to adjust the Zotero installation path in `package.json` if your Zotero is not installed in the default location.

3. Install dependencies with `pnpm install`.

4. Start development:
   ```
   pnpm start
   ```

## Building and Testing

- `pnpm build` produces the production XPI. For the test issuer and test PDF API, supply the test registration's export and run `pnpm build:dev`. This writes the unpacked extension to `dist/addon/`; it does **not** produce an XPI.
- To make a test XPI on macOS or Linux, run this from the repository root. The archive starts at `manifest.json`, not at `addon/`. Use the resulting file only in an isolated test profile.

  ```sh
  pnpm build:dev && (cd dist/addon && zip -qr - .) > dist/immersive-translate-test.xpi
  ```

- Run deterministic protocol/transport/session/queue/SQLite fixtures with `pnpm test` on Node 22.13+ after the locked development dependencies are available. They exercise the actual pinned SDK and production modules with synthetic fault boundaries (SQLite fixtures use private temporary files); they do not prove Zotero host compatibility.
- Bind `LIKE` and `NOT LIKE` patterns as query parameters, even for constants. Zotero rejects literal patterns before SQLite executes the query; a failure while checking the schema prevents the login engine from starting.
- Builds require `ZOTERO_OIDC_EXPORT_JSON`: paste the bare nonsecret JSON from the registered/enabled Zotero native object's **Copy configuration** action in this environment's management page. Do not wrap it in `{Code,Data}`, include a secret, hand-create a client ID, or copy another product's registration. The eight-field export must include `imt:api` in its `audience` array (and must not include the retired `imt:babeldoc-pdf` audience) and the exact `scope` string `"openid offline_access account:read pdf-translate:submit pdf-translate:read"`. Additional non-retired registered audiences are accepted.
- The export must list exactly one registered redirect URI of the form `http://127.0.0.1/<path>` (for example, `http://127.0.0.1/imt-zotero/callback`). Do not add a port, credentials, a query, or a fragment. Use a nonempty, case-sensitive path without escapes, wildcards, repeated slashes, or `.`/`..` segments. Zotero adds a randomly assigned loopback port at sign-in and keeps the path exactly as registered. Existing registrations using `/imt-zotero-oidc/callback` still work when that path is in their export.
- Production requires `ZOTERO_OIDC_ISSUER=https://auth.funstory.ai/oidc` and a management export for that issuer. A test issuer paired with its own matching export is still rejected in production mode.
- The CI build and tagged release both read the nonsecret repository Actions variables `ZOTERO_OIDC_ISSUER` and `ZOTERO_OIDC_EXPORT_JSON`. Set them from the production registration before building; no fallback registration is bundled.
- The SDK, browser, random loopback callback, LoginManager (including delayed saves), external SQLite and import lifecycle require separately authorized tests in an isolated Zotero profile/data directory. Never use ordinary profiles or real credentials in fixtures. Keep unsupported/unexecuted matrix entries explicitly unverified.
- The advertised UserInfo endpoint supplies identity. The PDF API exposes `GET /oidc/membership` for a client with membership permission. In an authorized integration test, verify the account card for a known test membership without recording tokens or response bodies.
- A verified Pro or Max membership with `expiresAt: null` shows a badge without an expiry row. A future UTC expiry schedules a refresh while the account pane is open. Only a verified `none` represents non-membership. Unknown tiers and failed requests show membership as unavailable.
- Exercise UserInfo in the bootstrap script context, not only in Node's global scope: the pinned SDK reads `ReadableStream` before sending even a bodyless GET. Supply the constructor from the same host window as `fetch` and `Response`.
- Test first install, replacement, disable/re-enable, full removal and cold startup in an isolated profile. First install and any replacement without a successful shutdown acknowledgement for that exact XPI transaction must wait for a full Zotero restart. No second installation is needed. Removal must preserve account and task data.
- Authorization transactions last at most five minutes; refresh grant and revocation network operations have a 30-second cancellation budget (followed by up to two 2-second UserInfo verification calls when needed) and no automatic HTTP retry. Only the exact token guard rejection can trigger a PDF request retry. For task creation, the queue first commits the paused state, then refreshes the session. A successful refresh allows one retry after the queue commits the submitting state again.

## Submitting Contributions

1. Create a new branch for your feature or bugfix:

   ```
   git checkout -b feature/your-feature-name
   ```

   or

   ```
   git checkout -b fix/issue-you-are-fixing
   ```

2. Make your changes, following the coding conventions below.

3. Test your changes thoroughly.

4. Commit your changes with clear, descriptive commit messages:

   ```
   git commit -m "feat: description of the feature"
   ```

5. Push your branch to your fork:

   ```
   git push origin feature/your-feature-name
   ```

6. Submit a pull request to the main repository.

## Code Style and Conventions

- Follow the existing code style and structure.
- Use descriptive variable and function names.
- Add comments for complex functionality.
- Keep functions small and focused on a single responsibility.
- Write clear commit messages describing what changes you made and why.

## Internationalization (i18n)

When adding or modifying user-facing text:

1. Add strings to the appropriate `.ftl` files in the `addon/locale` directory.
2. Make sure to add translations for all supported languages.
3. Use the appropriate IDs and structures as shown in existing files.

## Reporting Issues

- Use the [GitHub Issues](https://github.com/immersive-translate/zotero-immersivetranslate/issues) page to report bugs or suggest features.
- Before creating a new issue, please check if a similar issue already exists.
- Provide detailed information about the issue, including:
  - Steps to reproduce
  - Expected behavior
  - Actual behavior
  - Screenshots if applicable
  - Your environment (Zotero version, OS, etc.)
  - If relevant, include the task ID when reporting translation issues

## Communication

- For general discussion and feedback, join the [BabelDOC community](https://immersivetranslate.com/zh-Hans/docs/communities/).
- For specific technical questions, you can open an issue on GitHub.

Thank you for contributing to make Zotero BabelDOC better!
