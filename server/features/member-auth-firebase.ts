import { importX509, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { FirebaseWebConfig } from "../../shared/member-auth-types";
import { MEMBER_AUTH_LIMITS } from "../../shared/member-auth-types";
import {
  MemberAuthFailure,
  normalizedEmail,
  plainName,
} from "./member-auth-security";

export const FIREBASE_CERTS_ENDPOINT =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
export const FIREBASE_LOOKUP_ENDPOINT =
  "https://identitytoolkit.googleapis.com/v1/accounts:lookup";
export const FIREBASE_REMOTE_LIMITS = {
  deadlineMs: 5000,
  maxBytes: 64 * 1024,
} as const;

function object(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}
/** Owner input is only the flat public Web app configuration, never credentials JSON. */
export function firebaseConfiguration(
  env: NodeJS.ProcessEnv = process.env
): FirebaseWebConfig | null {
  const raw = env.RESPAWN_FIREBASE_WEB_CONFIG;
  if (!raw || Buffer.byteLength(raw, "utf8") > 8192) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!object(value) || Object.keys(value).length > 24) return null;
    for (const [key, item] of Object.entries(value)) {
      if (
        /private|secret|credential|service.?account|password|token|client_email|client_id|auth_uri|certificate_url/i.test(
          key
        ) ||
        typeof item !== "string" ||
        item.length > 2048 ||
        /-----BEGIN|\u0000|\r|\n/u.test(item) ||
        (key === "type" && /service.?account/i.test(item))
      )
        return null;
    }
    const { apiKey, authDomain, projectId, appId } = value;
    if (
      typeof apiKey !== "string" ||
      !/^AIza[A-Za-z0-9_-]{35}$/.test(apiKey) ||
      typeof projectId !== "string" ||
      !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(projectId) ||
      typeof authDomain !== "string" ||
      authDomain !== `${projectId}.firebaseapp.com` ||
      typeof appId !== "string" ||
      !/^1:[0-9]{1,20}:web:[a-f0-9]{8,64}$/.test(appId)
    )
      return null;
    // storageBucket, messagingSenderId, measurementId, databaseURL, etc. are never exposed.
    return { apiKey, authDomain, projectId, appId };
  } catch {
    return null;
  }
}

/** A timer races the entire fetch/read, including transports or streams ignoring AbortSignal. */
async function remoteJson(
  kind: "certs" | "lookup",
  config?: FirebaseWebConfig,
  idToken?: string
): Promise<{ value: unknown; cacheControl: string | null }> {
  const url =
    kind === "certs"
      ? FIREBASE_CERTS_ENDPOINT
      : `${FIREBASE_LOOKUP_ENDPOINT}?key=${encodeURIComponent(config!.apiKey)}`;
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout>;
  const failure = () =>
    new MemberAuthFailure(
      503,
      "Authentication is temporarily unavailable. Please try again."
    );
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      if (reader) void reader.cancel().catch(() => {});
      reject(failure());
    }, FIREBASE_REMOTE_LIMITS.deadlineMs);
  });
  const work = (async () => {
    const response = await fetch(url, {
      method: kind === "certs" ? "GET" : "POST",
      headers: {
        Accept: "application/json",
        ...(kind === "lookup" ? { "Content-Type": "application/json" } : {}),
      },
      ...(kind === "lookup" ? { body: JSON.stringify({ idToken }) } : {}),
      redirect: "error",
      signal: controller.signal,
    });
    if (
      timedOut ||
      !response.ok ||
      response.redirected ||
      !response.body ||
      Number(response.headers.get("content-length") ?? 0) >
        FIREBASE_REMOTE_LIMITS.maxBytes
    ) {
      if (response.body) void response.body.cancel().catch(() => {});
      throw failure();
    }
    reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    try {
      for (;;) {
        const chunk = await reader.read();
        if (timedOut) throw failure();
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > FIREBASE_REMOTE_LIMITS.maxBytes) {
          void reader.cancel().catch(() => {});
          throw failure();
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
      reader = undefined;
    }
    return {
      value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown,
      cacheControl: response.headers.get("cache-control"),
    };
  })();
  try {
    return await Promise.race([work, deadline]);
  } catch {
    throw failure();
  } finally {
    clearTimeout(timer!);
    controller.abort();
  }
}

type ImportedKey = Awaited<ReturnType<typeof importX509>>;
let keyCache:
  | { keys: Map<string, ImportedKey>; expiresAt: number; fetchedAt: number }
  | undefined;
let keyFlight: Promise<void> | undefined;
async function refreshKeys(): Promise<void> {
  if (keyFlight) return keyFlight;
  keyFlight = (async () => {
    const { value, cacheControl } = await remoteJson("certs");
    if (
      !object(value) ||
      !Object.keys(value).length ||
      Object.keys(value).length > 16
    )
      throw new Error("Invalid Firebase public keys");
    const keys = new Map<string, ImportedKey>();
    for (const [kid, certificate] of Object.entries(value)) {
      if (
        !/^[A-Za-z0-9_-]{1,128}$/.test(kid) ||
        typeof certificate !== "string" ||
        certificate.length > 8192 ||
        !certificate.startsWith("-----BEGIN CERTIFICATE-----")
      )
        throw new Error("Invalid Firebase public keys");
      keys.set(kid, await importX509(certificate, "RS256"));
    }
    const maxAge = cacheControl?.match(/(?:^|,)\s*max-age=(\d+)/i)?.[1];
    const ttl =
      maxAge === undefined
        ? 300_000
        : Math.min(Number(maxAge) * 1000, 3_600_000);
    const now = Date.now();
    keyCache = { keys, expiresAt: now + ttl, fetchedAt: now };
  })();
  try {
    await keyFlight;
  } finally {
    keyFlight = undefined;
  }
}
const secureTokenKey: JWTVerifyGetKey = async header => {
  if (
    header.alg !== "RS256" ||
    typeof header.kid !== "string" ||
    !/^[A-Za-z0-9_-]{1,128}$/.test(header.kid)
  )
    throw new Error("Invalid Firebase proof");
  if (!keyCache || keyCache.expiresAt <= Date.now()) await refreshKeys();
  else if (
    !keyCache.keys.has(header.kid) &&
    Date.now() - keyCache.fetchedAt >= 30_000
  )
    await refreshKeys();
  const key = keyCache?.keys.get(header.kid);
  if (!key) throw new Error("Invalid Firebase proof");
  return key;
};

export interface VerifiedFirebaseIdentity {
  projectId: string;
  uid: string;
  email: string;
  name: string;
  provider: "password" | "google.com";
  authTime: number;
  idTokenExpiresAt: number; // seconds, from verified exp
}
function seconds(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Signature and exact claims precede accounts:lookup. No token or provider response is retained. */
export async function verifyFirebaseIdToken(
  idToken: string,
  config: FirebaseWebConfig
): Promise<VerifiedFirebaseIdentity> {
  if (
    typeof idToken !== "string" ||
    !idToken ||
    Buffer.byteLength(idToken, "utf8") > MEMBER_AUTH_LIMITS.idTokenMaxBytes ||
    !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(idToken)
  )
    throw new MemberAuthFailure(400, "Invalid account details.");
  let result: Awaited<ReturnType<typeof jwtVerify>>;
  try {
    result = await jwtVerify(idToken, secureTokenKey, {
      algorithms: ["RS256"],
      issuer: `https://securetoken.google.com/${config.projectId}`,
      audience: config.projectId,
      requiredClaims: [
        "iss",
        "aud",
        "exp",
        "iat",
        "auth_time",
        "sub",
        "email",
        "email_verified",
        "firebase",
      ],
      clockTolerance: 0,
    });
  } catch (error) {
    if (error instanceof MemberAuthFailure) throw error;
    throw new MemberAuthFailure(401, "Firebase sign-in could not be verified.");
  }
  const { payload } = result;
  const now = Math.floor(Date.now() / 1000);
  const firebase = payload.firebase;
  const provider = object(firebase) ? firebase.sign_in_provider : undefined;
  let email: string;
  try {
    email = normalizedEmail(payload.email);
  } catch {
    throw new MemberAuthFailure(401, "Firebase sign-in could not be verified.");
  }
  if (
    payload.aud !== config.projectId ||
    payload.iss !== `https://securetoken.google.com/${config.projectId}` ||
    !seconds(payload.exp) ||
    payload.exp <= now ||
    !seconds(payload.iat) ||
    payload.iat > now ||
    payload.iat >= payload.exp ||
    !seconds(payload.auth_time) ||
    payload.auth_time > now ||
    payload.auth_time > payload.iat ||
    typeof payload.sub !== "string" ||
    !payload.sub.trim() ||
    payload.sub.length > 128 ||
    !payload.sub.isWellFormed() ||
    /[\u0000-\u001f\u007f]/u.test(payload.sub) ||
    (provider !== "google.com" && provider !== "password")
  )
    throw new MemberAuthFailure(401, "Firebase sign-in could not be verified.");
  if (payload.email_verified !== true)
    throw new MemberAuthFailure(403, "Verify your email before signing in.");
  const { value } = await remoteJson("lookup", config, idToken);
  const accounts = object(value) ? value.users : undefined;
  if (!Array.isArray(accounts) || accounts.length !== 1 || !object(accounts[0]))
    throw new MemberAuthFailure(401, "Firebase sign-in could not be verified.");
  const account = accounts[0];
  const validSince =
    typeof account.validSince === "string" &&
    /^\d{1,16}$/.test(account.validSince)
      ? Number(account.validSince)
      : account.validSince;
  const providers = account.providerUserInfo;
  if (
    account.localId !== payload.sub ||
    account.email !== payload.email ||
    account.emailVerified !== true ||
    (account.disabled !== undefined && account.disabled !== false) ||
    typeof validSince !== "number" ||
    !Number.isSafeInteger(validSince) ||
    validSince < 0 ||
    validSince > payload.auth_time ||
    !Array.isArray(providers) ||
    providers.length > 32 ||
    !providers.some(item => object(item) && item.providerId === provider)
  )
    throw new MemberAuthFailure(
      403,
      "Firebase account access could not be verified."
    );
  if (payload.exp <= Math.floor(Date.now() / 1000))
    throw new MemberAuthFailure(401, "Firebase sign-in could not be verified.");
  let name = "Respawn member";
  try {
    name = plainName(payload.name);
  } catch {
    /* Never trust a provider name as HTML or privileges. */
  }
  return {
    projectId: config.projectId,
    uid: payload.sub,
    email,
    name,
    provider,
    authTime: payload.auth_time,
    idTokenExpiresAt: payload.exp,
  };
}
