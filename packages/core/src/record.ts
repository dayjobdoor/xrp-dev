/** A plain object whose fields can be read without throwing: not `null`, not an array. */
export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** An untrusted JSON body as a record: `null`, arrays and scalars become `{}`. */
export const asRecord = (value: unknown): Record<string, unknown> => (isRecord(value) ? value : {});
