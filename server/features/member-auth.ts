import express, {
  type Express,
  type Request,
  type Response,
  type NextFunction,
} from "express";
import type { User } from "../../drizzle/schema";
import type { MemberAuthOptions } from "../../shared/member-auth-types";
import { MEMBER_AUTH_LIMITS } from "../../shared/member-auth-types";
import { COOKIE_NAME } from "../../shared/const";
import { getSessionCookieOptions } from "../_core/cookies";
import {
  browserCookie,
  clearBrowserCookie,
  CSRF_COOKIE,
  invalidSession,
  isToken,
  MemberAuthFailure,
  peerIp,
  randomToken,
  requireCsrf,
  SESSION_COOKIE,
  SESSION_MS,
  setBrowserCookie,
  strictInput,
} from "./member-auth-security";
import {
  chargeAttempts,
  firebaseAccount,
  firebaseSubjectHash,
  lookupSession,
  revokeStoredSession,
} from "./member-auth-storage";
import {
  firebaseConfiguration,
  verifyFirebaseIdToken,
} from "./member-auth-firebase";

/** Only cookie absence permits the legacy Manus resolver. Native expiry/errors never switch identities. */
export async function authenticateMemberSession(
  req: Request
): Promise<User | null> {
  try {
    const token = browserCookie(req, SESSION_COOKIE);
    if (token === undefined) return null;
    if (!isToken(token)) throw invalidSession();
    const user = await lookupSession(token);
    if (!user) throw invalidSession();
    return user;
  } catch {
    throw invalidSession();
  }
}

/** Shared with tRPC logout: legacy-only requests need no native CSRF; native requests do.
 * Await persistence; failure clears this browser's cookies but never reports successful revocation.
 */
export async function revokeMemberSession(
  req: Request,
  res: Response
): Promise<void> {
  const token = browserCookie(req, SESSION_COOKIE);
  if (token !== undefined) {
    if (!isToken(token)) throw invalidSession();
    requireCsrf(req);
  }
  await revokeAndClearNativeSession(token, res);
}

/** Internal server-only method switch. The OAuth callback may invoke this ONLY
 * after verifying its browser-bound state, exchanging the code and resolving
 * the authenticated Manus identity. It is not an HTTP/logout CSRF bypass.
 */
export async function revokeMemberSessionAfterVerifiedManusLogin(
  req: Request,
  res: Response
): Promise<void> {
  const token = browserCookie(req, SESSION_COOKIE);
  if (token !== undefined && !isToken(token)) throw invalidSession();
  await revokeAndClearNativeSession(token, res);
}

async function revokeAndClearNativeSession(
  token: string | undefined,
  res: Response
): Promise<void> {
  try {
    if (token !== undefined) await revokeStoredSession(token);
  } catch {
    throw new MemberAuthFailure(
      503,
      "Sign-out is temporarily unavailable. Please try again."
    );
  } finally {
    res.setHeader("Cache-Control", "private, no-store");
    clearBrowserCookie(res, SESSION_COOKIE);
    clearBrowserCookie(res, CSRF_COOKIE);
  }
}
function manusAvailable(): boolean {
  try {
    return Boolean(
      process.env.MANUS_PROJECT_ID &&
        process.env.MANUS_JWT_SECRET &&
        new URL(process.env.MANUS_OAUTH_API_URL ?? "").protocol === "https:" &&
        new URL(process.env.MANUS_OAUTH_PORTAL_URL ?? "").protocol === "https:"
    );
  } catch {
    return false;
  }
}
function route(fn: (req: Request, res: Response) => Promise<void>) {
  return (req: Request, res: Response, next: NextFunction) => {
    void fn(req, res).catch(next);
  };
}

export function registerMemberAuthRoutes(app: Express): void {
  const router = express.Router();
  router.use((_req, res, next) => {
    res.setHeader("Cache-Control", "private, no-store");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Expires", "0");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  });
  router.use((req, _res, next) => {
    const declaredBytes = Number(req.get("content-length") ?? 0);
    if (declaredBytes > MEMBER_AUTH_LIMITS.requestMaxBytes)
      return next(new MemberAuthFailure(413, "Account details are too large."));
    if (
      req.get("content-encoding") &&
      req.get("content-encoding") !== "identity"
    )
      return next(new MemberAuthFailure(415, "Send uncompressed JSON."));
    next();
  });
  // Parent registers this router BEFORE the application-wide parser.
  router.use(
    express.json({
      limit: MEMBER_AUTH_LIMITS.requestMaxBytes,
      strict: true,
      inflate: false,
    })
  );
  router.get("/options", (_req, res) => {
    const firebase = firebaseConfiguration();
    const options: MemberAuthOptions = {
      provider: "firebase",
      firebase,
      emailAvailable: Boolean(firebase),
      googleAvailable: Boolean(firebase),
      manusAvailable: manusAvailable(),
      emailVerificationAvailable: Boolean(firebase),
      passwordResetAvailable: Boolean(firebase),
    };
    res.json(options);
  });
  router.get("/csrf", (req, res) => {
    let existing: string | undefined;
    try {
      existing = browserCookie(req, CSRF_COOKIE);
    } catch {
      /* Replace malformed browser material. */
    }
    const csrfToken = isToken(existing) ? existing : randomToken();
    setBrowserCookie(res, CSRF_COOKIE, csrfToken, SESSION_MS);
    res.json({ csrfToken });
  });
  router.post(
    "/firebase/session",
    route(async (req, res) => {
      requireCsrf(req);
      if (!req.is("application/json"))
        throw new MemberAuthFailure(400, "Send account details as JSON.");
      const input = strictInput(req.body, ["idToken"]);
      if (
        typeof input.idToken !== "string" ||
        !input.idToken ||
        Buffer.byteLength(input.idToken, "utf8") >
          MEMBER_AUTH_LIMITS.idTokenMaxBytes
      )
        throw new MemberAuthFailure(400, "Invalid account details.");
      const config = firebaseConfiguration();
      if (!config)
        throw new MemberAuthFailure(
          503,
          "Firebase sign-in is not configured yet."
        );
      const identity = await verifyFirebaseIdToken(input.idToken, config);
      // All verification, including current account status, precedes every app DB write.
      await chargeAttempts(
        peerIp(req),
        firebaseSubjectHash(identity.projectId, identity.uid)
      );
      const token = randomToken();
      let oldToken: string | undefined;
      try {
        const existing = browserCookie(req, SESSION_COOKIE);
        if (existing !== undefined && !isToken(existing)) throw invalidSession();
        oldToken = existing;
      } catch {
        throw invalidSession();
      }
      const expiresAt = await firebaseAccount(identity, token, oldToken);
      const remainingMs = expiresAt - Date.now();
      if (remainingMs <= 0) throw invalidSession();
      setBrowserCookie(res, SESSION_COOKIE, token, remainingMs);
      // A successful explicit Firebase login replaces the browser's legacy
      // identity, not its saved user/content. Do not leave a different HttpOnly
      // Manus cookie waiting to become active when the native lease expires.
      res.clearCookie(COOKIE_NAME, getSessionCookieOptions(req));
      res.json({ ok: true, expiresAt });
    })
  );
  router.post(
    "/logout",
    route(async (req, res) => {
      requireCsrf(req);
      await revokeMemberSession(req, res);
      res.json({ ok: true });
    })
  );
  // Removed password/direct Google endpoints must never fall into a generic SPA success response.
  router.use((_req, res) =>
    res.status(404).json({ error: "Authentication endpoint not found." })
  );
  router.use(
    (error: unknown, _req: Request, res: Response, _next: NextFunction) => {
      const type = (error as { type?: string })?.type;
      const status =
        error instanceof MemberAuthFailure
          ? error.status
          : type === "entity.too.large"
            ? 413
            : type === "entity.parse.failed"
              ? 400
              : type === "encoding.unsupported" ||
                  type === "charset.unsupported"
                ? 415
                : 503;
      const message =
        error instanceof MemberAuthFailure
          ? error.message
          : status === 413
            ? "Account details are too large."
            : status === 400 || status === 415
              ? "Invalid account details."
              : "Authentication is temporarily unavailable. Please try again.";
      if (status === 429) res.setHeader("Retry-After", "900");
      res.status(status).json({ error: message });
    }
  );
  app.use("/api/auth", router);
}
