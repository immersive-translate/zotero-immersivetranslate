import { futureMembershipExpiry, type SessionProfile } from "./session-owner";

export type AccountAction = "login" | "cancel" | "logout" | "retry-logout";

export type AccountPaneView = {
  status: string;
  action?: AccountAction;
  signedIn?: boolean;
  profile?: SessionProfile;
  error?: string;
};

const actions: readonly AccountAction[] = [
  "login",
  "cancel",
  "logout",
  "retry-logout",
];
const avatarOrigins: Record<string, true> = {
  "https://s.immersivetranslate.com": true,
  "https://avatars.githubusercontent.com": true,
  "https://lh3.googleusercontent.com": true,
};
const rasterTypes: Record<string, true> = {
  "image/avif": true,
  "image/gif": true,
  "image/jpeg": true,
  "image/png": true,
  "image/webp": true,
};
const maxAvatarBytes = 1024 * 1024;
type PaneLifecycle = {
  paneID: string;
  onEnter: () => void;
  onSearchShow: () => void;
  onExpiry: () => void;
};

type PaneState = {
  pane: Element;
  visibility: () => "selected" | "search" | undefined;
  onSearchShow: () => void;
  onExpiry: () => void;
  timer?: { id: number; expiresAt: string };
  image?: HTMLImageElement;
  listeners: AbortController;
};
const avatarRequests = new WeakMap<
  HTMLImageElement,
  { url: string; stop: (clear?: boolean) => void }
>();
const paneStates = new WeakMap<Document, PaneState>();
const maxTimerDelay = 2_147_483_647;

function clearExpiry(doc: Document, state: PaneState): void {
  if (!state.timer) return;
  doc.defaultView?.clearTimeout(state.timer.id);
  state.timer = undefined;
}

function disposePane(doc: Document, state: PaneState): void {
  if (state.listeners.signal.aborted) return;
  state.listeners.abort();
  clearExpiry(doc, state);
  if (state.image) {
    avatarRequests.get(state.image)?.stop(false);
    avatarRequests.delete(state.image);
  }
  if (paneStates.get(doc) === state) paneStates.delete(doc);
}

export function bindAccountPane(
  doc: Document,
  pane: Element,
  signal: AbortSignal,
  lifecycle: PaneLifecycle,
): void {
  const window = doc.defaultView;
  // Zotero dispatches `showing` only to direct children of the host pane container.
  const root = pane.parentElement;
  const container = root?.parentElement as HTMLDivElement | null | undefined;
  const navigation = doc.getElementById("prefs-navigation") as
    | (Element & { value: string | null })
    | null;
  if (
    !window ||
    !root ||
    !container?.classList.contains("pane-container") ||
    !navigation ||
    signal.aborted
  )
    return;
  const previous = paneStates.get(doc);
  if (previous?.pane === pane) return;
  if (previous) disposePane(doc, previous);

  // Zotero clears the sidebar selection and shows the panes during search.
  // Paint search results from memory; only a selected wrapper's showing
  // event counts as an entry that can refresh the profile.
  const isSelected = () => navigation.value === lifecycle.paneID;
  let shown = false;
  let entered = false;
  let returning = false;
  const listeners = new AbortController();
  const options = { signal: listeners.signal };
  const state: PaneState = {
    pane,
    visibility: () => {
      if (
        listeners.signal.aborted ||
        doc.hidden ||
        container.hidden ||
        !pane.isConnected
      )
        return;
      const selectedPane = navigation.value;
      if (!selectedPane) return "search";
      if (shown && selectedPane === lifecycle.paneID) return "selected";
    },
    onSearchShow: lifecycle.onSearchShow,
    onExpiry: lifecycle.onExpiry,
    listeners,
  };
  paneStates.set(doc, state);
  const syncVisiblePane = () => {
    const visibility = state.visibility();
    if (visibility === "search") {
      state.onSearchShow();
    } else if (visibility === "selected" && !entered) {
      entered = true;
      lifecycle.onEnter();
    }
  };
  const leave = () => {
    entered = false;
    returning = false;
    if (state.visibility() !== "search") clearExpiry(doc, state);
  };
  const dispose = () => disposePane(doc, state);
  signal.addEventListener("abort", dispose, { ...options, once: true });
  root.addEventListener("unload", dispose, { ...options, once: true });
  window.addEventListener("unload", dispose, { ...options, once: true });
  root.addEventListener(
    "showing",
    () => {
      shown = isSelected() && !container.hidden;
      if (!shown) leave();
      syncVisiblePane();
    },
    options,
  );
  navigation.addEventListener(
    "select",
    () => {
      if (!isSelected()) {
        shown = false;
        leave();
      }
    },
    options,
  );
  window.addEventListener(
    "deactivate",
    () => {
      returning = entered;
    },
    options,
  );
  window.addEventListener(
    "activate",
    () => {
      if (returning) entered = false;
      returning = false;
      syncVisiblePane();
    },
    options,
  );
  doc.addEventListener("visibilitychange", syncVisiblePane, options);
}

function trustedAvatar(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      !Object.hasOwn(avatarOrigins, url.origin)
    )
      return undefined;
    url.hash = "";
    return url.href;
  } catch {
    return undefined;
  }
}

async function fetchAvatar(
  url: string,
  signal: AbortSignal,
): Promise<Blob | undefined> {
  // Never hand the profile URL to chrome's image loader: it could follow redirects.
  const response = await fetch(url, {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    cache: "no-store",
    signal,
  });
  const type = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    .trim()
    .toLowerCase();
  const body = response.body;
  if (!body) return undefined;
  if (
    signal.aborted ||
    !response.ok ||
    !type ||
    !Object.hasOwn(rasterTypes, type)
  ) {
    await body.cancel();
    return undefined;
  }
  // With no mode, getReader() returns the default reader, not Gecko's BYOB alternative.
  const reader = body.getReader() as ReadableStreamDefaultReader;
  const chunks: BlobPart[] = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = (await reader.read()) as
      | { done: true; value?: undefined }
      | { done: false; value: Uint8Array<ArrayBuffer> };
    if (done) return bytes ? new Blob(chunks, { type }) : undefined;
    bytes += value.byteLength;
    if (bytes > maxAvatarBytes) {
      await reader.cancel();
      return undefined;
    }
    chunks.push(value);
  }
}

function updateAvatar(
  doc: Document,
  state: PaneState,
  picture: string | undefined,
  canFetch: boolean,
): void {
  const image = doc.getElementById("oidc-avatar-image") as HTMLImageElement;
  state.image = image;
  const url = trustedAvatar(picture);
  const previous = avatarRequests.get(image);
  if (previous?.url === url) return;
  previous?.stop();
  avatarRequests.delete(image);
  if (!url || !canFetch) return;

  const controller = new AbortController();
  const { signal } = controller;
  const stop = (clear = true) => {
    controller.abort();
    if (clear) {
      image.hidden = true;
      image.removeAttribute("src");
    }
  };
  avatarRequests.set(image, { url, stop });
  void (async () => {
    let objectUrl: string | undefined;
    try {
      const blob = await fetchAvatar(url, signal);
      if (
        !blob ||
        signal.aborted ||
        doc.getElementById("oidc-account") !== state.pane
      )
        return;
      objectUrl = URL.createObjectURL(blob);
      image.src = objectUrl;
      await image.decode();
      if (!signal.aborted && doc.getElementById("oidc-account") === state.pane)
        image.hidden = false;
    } catch {
      // Silent fallback: the avatar placeholder is already visible.
      if (!signal.aborted && doc.getElementById("oidc-account") === state.pane)
        image.removeAttribute("src");
    } finally {
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    }
  })();
}

function setText(node: Element, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

function control(doc: Document, id: string): HTMLElement {
  return doc.getElementById(id) as HTMLElement;
}

function scheduleExpiry(
  doc: Document,
  state: PaneState,
  expiresAt: string,
  expires: number,
): void {
  const window = doc.defaultView;
  if (!window) return;
  const timer = {
    expiresAt,
    id: window.setTimeout(
      () => {
        if (state.timer !== timer) return;
        state.timer = undefined;
        const visibility = state.visibility();
        if (!visibility || doc.getElementById("oidc-account") !== state.pane)
          return;
        const remaining = futureMembershipExpiry(expiresAt);
        if (remaining !== undefined) {
          scheduleExpiry(doc, state, expiresAt, remaining);
          return;
        }
        if (visibility === "search") {
          state.onSearchShow();
        } else {
          updateMembership(doc, state, undefined, true);
          state.onExpiry();
        }
      },
      Math.max(1, Math.min(expires - Date.now(), maxTimerDelay)),
    ),
  };
  state.timer = timer;
}

function updateMembership(
  doc: Document,
  state: PaneState,
  membership: SessionProfile["membership"] | undefined,
  signedIn: boolean,
): void {
  const pro = control(doc, "oidc-membership-pro");
  const max = control(doc, "oidc-membership-max");
  const details = control(doc, "oidc-membership-details");
  const none = control(doc, "oidc-membership-none");
  const unavailable = control(doc, "oidc-membership-unavailable");
  const expiry = control(doc, "oidc-membership-expires");

  let tier: "pro" | "max" | undefined;
  let message: "none" | "unavailable" | "expires" | undefined;
  let date: number | undefined;
  if (signedIn) {
    if (membership?.tier === "none" && membership.expiresAt === null) {
      message = "none";
    } else if (
      (membership?.tier === "pro" || membership?.tier === "max") &&
      membership.expiresAt === null
    ) {
      tier = membership.tier;
    } else if (
      (membership?.tier === "pro" || membership?.tier === "max") &&
      typeof membership.expiresAt === "string"
    ) {
      const expires = futureMembershipExpiry(membership.expiresAt);
      if (expires !== undefined) {
        tier = membership.tier;
        date = expires;
        message = "expires";
        if (state.timer?.expiresAt !== membership.expiresAt) {
          clearExpiry(doc, state);
          scheduleExpiry(doc, state, membership.expiresAt, expires);
        }
      }
    }
    if (!tier && !message) message = "unavailable";
  }
  // A generic render may drop the expired claim just before the timer runs.
  // Keep an already-due timer unless the account or expiry changed.
  if (
    date === undefined &&
    state.timer &&
    (!signedIn ||
      (membership && membership.expiresAt !== state.timer.expiresAt) ||
      futureMembershipExpiry(state.timer.expiresAt) !== undefined)
  ) {
    clearExpiry(doc, state);
  }
  const dateArgs = date === undefined ? null : JSON.stringify({ date });
  if (expiry.getAttribute("data-l10n-args") !== dateArgs) {
    setText(expiry, "");
    if (dateArgs) expiry.setAttribute("data-l10n-args", dateArgs);
    else expiry.removeAttribute("data-l10n-args");
  }
  pro.hidden = tier !== "pro";
  max.hidden = tier !== "max";
  none.hidden = message !== "none";
  unavailable.hidden = message !== "unavailable";
  expiry.hidden = message !== "expires";
  details.hidden = !message;
}

export function renderAccountPane(doc: Document, view: AccountPaneView): void {
  const state = paneStates.get(doc);
  const visibility = state?.visibility();
  if (
    !state ||
    !visibility ||
    doc.getElementById("oidc-account") !== state.pane
  )
    return;
  const selected = visibility === "selected";

  const profile = view.signedIn ? view.profile : undefined;
  const displayName =
    profile?.displayName === profile?.maskedEmail
      ? ""
      : (profile?.displayName ?? "");
  const name = control(doc, "oidc-account-name");
  const email = control(doc, "oidc-account-email");
  const initial = displayName.codePointAt(0);
  setText(
    control(doc, "oidc-avatar-initial"),
    initial === undefined
      ? ""
      : String.fromCodePoint(initial).toLocaleUpperCase(),
  );
  setText(name, displayName);
  setText(email, profile?.maskedEmail ?? "");
  name.hidden = !displayName;
  email.hidden = !profile?.maskedEmail;
  control(doc, "oidc-avatar").hidden = !view.signedIn;
  control(doc, "oidc-account-summary").hidden = !view.signedIn && !view.status;
  setText(doc.getElementById("oidc-status")!, view.status);
  setText(doc.getElementById("oidc-account-error")!, view.error ?? "");
  updateMembership(doc, state, profile?.membership, !!view.signedIn);
  updateAvatar(doc, state, profile?.picture, selected);

  const focused = doc.activeElement;
  let moveFocus = false;
  let nextButton: HTMLElement | undefined;
  for (const action of actions) {
    const button = control(doc, `oidc-${action}`);
    if (action === view.action) {
      button.removeAttribute("hidden");
      nextButton = button;
    } else {
      if (button === focused) moveFocus = true;
      button.setAttribute("hidden", "true");
    }
  }
  control(doc, "oidc-account-actions").hidden = !nextButton;
  if (moveFocus) (nextButton ?? control(doc, "oidc-account-heading")).focus();
}
