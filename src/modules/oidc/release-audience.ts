export const pdfAudience = "imt:api";
export const retiredPdfAudience = "imt:babeldoc-pdf";

export function includesPdfAudience(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= 16 &&
    value.includes(pdfAudience) &&
    !value.includes(retiredPdfAudience) &&
    value.every(
      (audience) =>
        typeof audience === "string" &&
        audience.length > 0 &&
        audience.length <= 256 &&
        !/\s/u.test(audience),
    ) &&
    new Set(value).size === value.length
  );
}
