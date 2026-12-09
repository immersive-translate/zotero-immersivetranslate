export type Binding = {
  environment: string;
  issuer: string;
  clientId: string;
  sub: string;
};
export type Owner = Pick<Binding, "environment" | "issuer" | "sub">;
export type Phase =
  | "preparing"
  | "submitting"
  | "submitted"
  | "awaitingDelivery"
  | "paused"
  | "submissionUnknown"
  | "legacyCompleted"
  | "legacyAbandoned";
export type ResultKind = "dual" | "translation";
export type Delivery =
  | { state: "notStarted" | "importPending" | "deliveryUnknown" }
  | { state: "imported"; attachmentId: number };
export type Details = {
  attachmentId: number;
  parentItemId: number | null;
  libraryId: number;
  attachmentFilename: string;
  targetLanguage: string;
  results: Partial<Record<ResultKind, Delivery>>;
  hidden: boolean;
  error: string | null;
};
export type Task = {
  id: string;
  owner: Owner;
  phase: Phase;
  pdfId: string | null;
  legacySource: string | null;
  details: Details;
};
export type Lease = {
  generation: number;
  binding: Binding;
  signal: AbortSignal;
};
export function sameOwner(a: Owner, b: Owner): boolean {
  return (
    a.environment === b.environment && a.issuer === b.issuer && a.sub === b.sub
  );
}
export function sameBinding(a: Binding, b: Binding): boolean {
  return sameOwner(a, b) && a.clientId === b.clientId;
}
export class OidcError extends Error {
  constructor(public readonly classification: string) {
    super(classification);
  }
}
export function classification(error: unknown): string {
  return error instanceof OidcError ? error.classification : "operation_failed";
}
export function bindingFrom(value: unknown): Binding {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new OidcError("state_invalid");
  const v = value as Record<string, unknown>;
  if (
    Object.keys(v).sort().join() !== "clientId,environment,issuer,sub" ||
    [v.environment, v.issuer, v.clientId, v.sub].some(
      (x) => typeof x !== "string" || !x,
    )
  )
    throw new OidcError("state_invalid");
  return v as Binding;
}
export function detailsFrom(value: unknown): Details {
  const d = value as Details;
  if (
    !d ||
    Object.keys(d).sort().join() !==
      "attachmentFilename,attachmentId,error,hidden,libraryId,parentItemId,results,targetLanguage" ||
    !Number.isSafeInteger(d.attachmentId) ||
    d.attachmentId <= 0 ||
    !Number.isSafeInteger(d.libraryId) ||
    !(
      d.parentItemId === null ||
      (Number.isSafeInteger(d.parentItemId) && d.parentItemId > 0)
    ) ||
    typeof d.attachmentFilename !== "string" ||
    !d.attachmentFilename ||
    typeof d.targetLanguage !== "string" ||
    !d.targetLanguage ||
    typeof d.hidden !== "boolean" ||
    !(d.error === null || typeof d.error === "string") ||
    !d.results ||
    Array.isArray(d.results)
  )
    throw new OidcError("task_metadata_invalid");
  const entries = Object.entries(d.results);
  if (!entries.length || entries.length > 2)
    throw new OidcError("task_metadata_invalid");
  for (const [kind, result] of entries) {
    if (
      !["dual", "translation"].includes(kind) ||
      !result ||
      (result.state === "imported"
        ? Object.keys(result).sort().join() !== "attachmentId,state" ||
          !Number.isSafeInteger(result.attachmentId) ||
          result.attachmentId <= 0
        : Object.keys(result).join() !== "state" ||
          !["notStarted", "importPending", "deliveryUnknown"].includes(
            result.state,
          ))
    )
      throw new OidcError("task_metadata_invalid");
  }
  return d;
}
export function allDelivered({
  results: { dual, translation },
}: Details): boolean {
  return (
    !!(dual || translation) &&
    (!dual || dual.state === "imported") &&
    (!translation || translation.state === "imported")
  );
}
export function unknownDelivery(task: Task): boolean {
  return Object.values(task.details.results).some(
    (r) => r?.state === "deliveryUnknown" || r?.state === "importPending",
  );
}
export function activeTask(task: Task): boolean {
  return ["preparing", "submitting", "submitted", "awaitingDelivery"].includes(
    task.phase,
  );
}
