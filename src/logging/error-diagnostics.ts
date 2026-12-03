export type ErrorDiagnostic = {
  type: string;
  code?: string | number;
  statusCode?: number;
  retryAfterSeconds?: number;
  causes?: ErrorDiagnostic[];
};

/** Only machine-readable metadata: messages, URLs, stacks and SDK payloads stay private. */
export function errorDiagnostics(error: unknown): ErrorDiagnostic {
  const seen = new Set<object>();
  let remaining = 6;
  const identifier = (value: unknown): value is string => typeof value === "string" && /^[A-Za-z_][A-Za-z0-9_]{0,47}$/.test(value);
  const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
  const visit = (value: unknown, depth: number): ErrorDiagnostic => {
    if (!value || typeof value !== "object") return { type: "Unknown" };
    seen.add(value); remaining--;
    const record = value as Record<string, unknown>;
    const result: ErrorDiagnostic = { type: identifier(record.name) ? record.name : "Unknown" };
    if (identifier(record.code) || integer(record.code)) result.code = record.code;
    const status = record.error_code ?? record.statusCode ?? record.status;
    if (integer(status) && status >= 100 && status <= 599) result.statusCode = status;
    const parameters = record.parameters as { retry_after?: unknown } | undefined;
    if (integer(parameters?.retry_after) && parameters.retry_after >= 0) result.retryAfterSeconds = parameters.retry_after;
    if (depth < 3 && remaining > 0) {
      const children = [record.cause, record.error, ...(Array.isArray(record.errors) ? record.errors.slice(0, 3) : [])];
      for (const child of children) {
        if (remaining <= 0) break;
        if (child && typeof child === "object" && !seen.has(child)) {
          (result.causes ??= []).push(visit(child, depth + 1));
        }
      }
    }
    return result;
  };
  try { return visit(error, 0); }
  catch { return { type: "Unknown" }; }
}
