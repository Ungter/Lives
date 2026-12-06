// One consistent error shape for the whole API: { error: { code, message, details? } }.
import type { Context } from "hono";
import { ZodError } from "zod";
import type { Logger } from "../lib/log.js";

export type ApiErrorCode =
  | "validation_error"
  | "not_found"
  | "conflict"
  | "thesis_rejected"
  | "owner_signature_required"
  | "unauthorized"
  | "upstream_error"
  | "internal_error";

const STATUS: Record<ApiErrorCode, 400 | 401 | 403 | 404 | 409 | 422 | 500 | 502> = {
  validation_error: 400,
  not_found: 404,
  conflict: 409,
  thesis_rejected: 422,
  owner_signature_required: 403,
  unauthorized: 401,
  upstream_error: 502,
  internal_error: 500,
};

export interface ErrorBody {
  error: { code: ApiErrorCode; message: string; details?: unknown };
}

export class ApiError extends Error {
  readonly code: ApiErrorCode;
  readonly details?: unknown;
  constructor(code: ApiErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = "ApiError";
    this.code = code;
    this.details = details;
  }
  get status(): number {
    return STATUS[this.code];
  }
}

export const notFound = (what: string, id?: string): ApiError => new ApiError("not_found", id ? `${what} ${id} not found` : `${what} not found`);
export const conflict = (message: string, details?: unknown): ApiError => new ApiError("conflict", message, details);
export const invalid = (message: string, details?: unknown): ApiError => new ApiError("validation_error", message, details);

export function zodDetails(err: ZodError): { path: string; message: string }[] {
  return err.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
}

export function errorResponse(c: Context, err: unknown, logger?: Logger): Response {
  if (err instanceof ApiError) {
    const body: ErrorBody = { error: { code: err.code, message: err.message, ...(err.details !== undefined ? { details: err.details } : {}) } };
    return c.json(body, err.status as 400);
  }
  if (err instanceof ZodError) {
    const body: ErrorBody = { error: { code: "validation_error", message: "request validation failed", details: zodDetails(err) } };
    return c.json(body, 400);
  }
  logger?.error("unhandled api error", err);
  const body: ErrorBody = { error: { code: "internal_error", message: "internal error" } };
  return c.json(body, 500);
}
