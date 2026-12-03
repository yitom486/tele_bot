import type { Context } from "hono";
import type { z } from "zod";
import type { PrincipalId, SessionRecord } from "../domain/models";
import { isSessionOwnedByUser } from "../domain/rules";
import type { SessionUseCases } from "../ports/inbound";
import type { AppHonoEnv } from "./middleware/auth";

export class HttpRequestError extends Error {
  constructor(
    public readonly status: 400 | 401 | 403 | 404 | 503,
    message: string,
  ) {
    super(message);
    this.name = "HttpRequestError";
  }
}

export async function parseJsonBody<T>(c: Context<AppHonoEnv>, schema: z.ZodType<T>): Promise<T> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new HttpRequestError(400, "Invalid JSON request body");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
    throw new HttpRequestError(400, msg || "Validation failed");
  }
  return parsed.data;
}

export async function parseOptionalJsonBody<T>(
  c: Context<AppHonoEnv>,
  schema: z.ZodType<T>,
): Promise<T> {
  const text = await c.req.text();
  let raw: unknown = {};
  if (text.trim()) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw new HttpRequestError(400, "Invalid JSON request body");
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
    throw new HttpRequestError(400, msg || "Validation failed");
  }
  return parsed.data;
}

export function requireActiveSession(
  sessionUseCases: SessionUseCases,
  sessionId: string,
  userId?: PrincipalId | number,
): SessionRecord {
  const session = sessionUseCases.getActiveSessionRecord(sessionId);
  if (!session) {
    throw new HttpRequestError(404, "Session not found");
  }
  if (userId !== undefined && !isSessionOwnedByUser(session, userId)) {
    throw new HttpRequestError(403, "Forbidden: session belongs to another user");
  }
  return session;
}
