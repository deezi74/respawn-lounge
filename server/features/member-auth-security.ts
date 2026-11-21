import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Request, Response } from "express";
import { z } from "zod";
import { MEMBER_AUTH_LIMITS as LIMITS } from "../../shared/member-auth-types";

export const SESSION_COOKIE = "__Host-respawn_session";
export const CSRF_COOKIE = "__Host-respawn_csrf";
export const SESSION_MS = 60 * 60 * 1000;

export class MemberAuthFailure extends Error {
  readonly statusCode: number;
  constructor(
    public status: number,
    message: string
  ) {
    super(message);
    this.statusCode = status;
  }
}
export const invalidSession = () =>
  new MemberAuthFailure(401, "Authentication required.");
export const busy = () =>
  new MemberAuthFailure(429, "Too many attempts. Please try again later.");
export const digest = (value: string) =>
  createHash("sha256").update(value, "utf8").digest("hex");
export const randomToken = () => randomBytes(32).toString("base64url");
export const isToken = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[A-Za-z0-9_-]{43}$/.test(value) &&
  Buffer.from(value, "base64url").toString("base64url") === value;
export function equalSecret(left: string, right: string): boolean {
  const a = Buffer.from(left),
    b = Buffer.from(right);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Reject ambiguous duplicate cookies; native material must never fall through to Manus. */
export function browserCookie(req: Request, name: string): string | undefined {
  const matches = (req.headers.cookie ?? "")
    .split(";")
    .map(part => part.trim())
    .filter(part => part.split("=", 1)[0] === name);
  if (!matches.length) return undefined;
  if (matches.length !== 1 || !matches[0].startsWith(`${name}=`))
    throw invalidSession();
  try {
    return decodeURIComponent(matches[0].slice(name.length + 1));
  } catch {
    throw invalidSession();
  }
}
const cookieOptions = {
  httpOnly: true,
  secure: true,
  sameSite: "none" as const,
  path: "/",
};
export function setBrowserCookie(
  res: Response,
  name: string,
  value: string,
  maxAge: number
) {
  res.cookie(name, value, { ...cookieOptions, maxAge });
}
export function clearBrowserCookie(res: Response, name: string) {
  res.clearCookie(name, cookieOptions);
}
export function requireCsrf(req: Request) {
  let cookie: string | undefined;
  try {
    cookie = browserCookie(req, CSRF_COOKIE);
  } catch {
    /* generic error */
  }
  const header = req.get("X-Respawn-CSRF");
  if (
    !isToken(cookie) ||
    !isToken(header) ||
    !equalSecret(cookie, header) ||
    req.get("Sec-Fetch-Site") === "cross-site"
  )
    throw new MemberAuthFailure(403, "Refresh this page and try again.");
  // No cross-origin CORS is enabled; the non-simple header prevents login CSRF.
}
export function normalizedEmail(value: unknown): string {
  if (typeof value !== "string" || value.length > 1024)
    throw new MemberAuthFailure(400, "Enter a valid email address.");
  const email = value.trim().toLowerCase();
  if (
    email.length > LIMITS.emailCharacters ||
    Buffer.byteLength(email, "utf8") > LIMITS.emailCharacters ||
    !z.email().safeParse(email).success
  )
    throw new MemberAuthFailure(400, "Enter a valid email address.");
  return email;
}
export function plainName(value: unknown): string {
  if (typeof value !== "string" || value.length > 240)
    throw new MemberAuthFailure(400, "Enter a name of 1–60 characters.");
  const name = value.trim();
  if (
    !name ||
    Array.from(name).length > LIMITS.nameCharacters ||
    /[<>\u0000-\u001f\u007f]/u.test(name) ||
    !name.isWellFormed()
  )
    throw new MemberAuthFailure(
      400,
      "Enter a name of 1–60 plain-text characters."
    );
  return name;
}
export function strictInput(
  value: unknown,
  fields: string[]
): Record<string, unknown> {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some(key => !fields.includes(key))
  )
    throw new MemberAuthFailure(400, "Invalid account details.");
  return value as Record<string, unknown>;
}
/** Socket peer only: unauthenticated proxy headers are not an identity. */
export function peerIp(req: Request): string {
  return req.socket.remoteAddress ?? "unknown-peer";
}
