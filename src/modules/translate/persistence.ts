import { getTaskKeys, getTaskText } from "./store";
import { engine, notifyOidcError } from "../oidc/engine";
import { OidcError } from "../oidc/types";
import { getString } from "../../utils/locale";

function legacyCandidate(key: string, source: string, number: number) {
  let value: unknown;
  try {
    const raw = getTaskText(key);
    value = typeof raw === "string" ? JSON.parse(raw) : raw;
  } catch (error) {
    const cause =
      error instanceof SyntaxError
        ? new OidcError("legacy_metadata_invalid")
        : error;
    return {
      source,
      label: `${number}: ${getString("oidc-legacy-item-unidentified")}`,
      read() {
        throw cause;
      },
    };
  }

  // Only show descriptive fields and the picker number, never the internal source key or path.
  const record =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : undefined;
  const filename =
    typeof record?.attachmentFilename === "string"
      ? record.attachmentFilename.split(/[\\/]/).pop()
      : undefined;
  const title =
    typeof record?.parentItemTitle === "string" &&
    !/[\\/]/.test(record.parentItemTitle)
      ? record.parentItemTitle
      : undefined;
  const name = (filename?.trim() || title || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
  const language =
    typeof record?.targetLanguage === "string" &&
    /^[a-z]{2,8}(?:-[a-z\d]{1,8})*$/i.test(record.targetLanguage)
      ? ` (${record.targetLanguage})`
      : "";
  return {
    source,
    label: `${number}: ${name ? name + language : getString("oidc-legacy-item-unidentified")}`,
    read: () => value,
  };
}

/** The legacy source is read only, and is never enumerated at login/startup. */
export async function selectLegacyBatch(
  window: Window,
  managerIsOpen: () => boolean,
): Promise<void> {
  try {
    const current = engine();
    if (!current.requireReady()) return;
    const lease = current.session.capture();
    const prefix = `${addon.data.config.prefsPrefix}.task:`;
    const candidates = getTaskKeys().map((key, index) => {
      current.session.assert(lease);
      return legacyCandidate(key, `${prefix}${key}`, index + 1);
    });
    current.session.assert(lease);
    if (!managerIsOpen()) return;
    const selected = window.prompt(
      `${getString("oidc-legacy-select")}\n${candidates.map((item) => item.label).join("\n")}`,
      "",
    );
    if (selected === null || selected.trim() === "") return;
    if (!managerIsOpen()) return;
    current.session.assert(lease);
    const indices = selected.split(",").map((part) => Number(part.trim()) - 1);
    if (
      indices.some(
        (index) =>
          !Number.isInteger(index) || index < 0 || index >= candidates.length,
      )
    )
      throw new OidcError("legacy_selection_invalid");
    if (!window.confirm(getString("oidc-legacy-confirm"))) return;
    if (!managerIsOpen()) return;
    current.session.assert(lease);
    const batch = [...new Set(indices)].map((index) => candidates[index]);
    const outcomes = await current.adoptLegacy(batch, lease);
    if (!managerIsOpen()) return;
    current.session.assert(lease);
    const lines = outcomes.map((outcome, index) => {
      const source = batch[index].label;
      switch (outcome.status) {
        case "adopted":
          return getString("oidc-legacy-adopted", { args: { source } });
        case "already_adopted":
          return getString("oidc-legacy-already-adopted", { args: { source } });
        case "failed":
          return getString("oidc-legacy-failed", {
            args: { source, code: outcome.code },
          });
        case "not_attempted":
          return getString("oidc-legacy-not-attempted", {
            args: {
              source,
              code:
                outcome.code === "no_pdf_id"
                  ? getString("oidc-legacy-no-pdf-id")
                  : outcome.code,
            },
          });
      }
    });
    window.alert(`${getString("oidc-legacy-summary")}\n${lines.join("\n")}`);
  } catch (error) {
    if (managerIsOpen()) notifyOidcError(error);
  }
}
