import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import express, { type Request } from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  decodeJwt,
  generateKeyPair,
  importPKCS8,
  SignJWT,
  type JWTPayload,
} from "jose";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COOKIE_NAME } from "../shared/const";

const fake = vi.hoisted(() => ({
  records: new Map<string, any>(),
  concurrentCommits: new Map<string, any>(),
  users: new Map<number, any>(),
  nextUser: 1,
  tail: Promise.resolve(),
  transactionStarts: 0,
  rollbacks: 0,
  lockReads: [] as string[],
  writes: [] as string[],
  unavailable: false,
  failKind: undefined as string | undefined,
  failReadKind: undefined as string | undefined,
  transientFailures: [] as string[],
  userReadHook: undefined as (() => void) | undefined,
  recordReadHook: undefined as
    | ((kind: string, id: string, locked: boolean) => Promise<void> | void)
    | undefined,
  commitHook: undefined as ((writes: string[]) => Promise<void>) | undefined,
}));
vi.mock("./features/store", async () => {
  const { MySqlDialect } = await import("drizzle-orm/mysql-core");
  const { getTableName } = await import("drizzle-orm");
  const dialect = new MySqlDialect();
  const duplicate = () =>
    Object.assign(new Error("Mock wrapped duplicate"), {
      cause: Object.assign(new Error("Mock duplicate"), {
        code: "ER_DUP_ENTRY",
      }),
    });
  function matching(condition: any, row: any) {
    if (!condition) return true;
    const compiled = dialect.sqlToQuery(condition);
    const fields = [
      ...compiled.sql.matchAll(/`(?:users|appRecords)`\.`([^`]+)` = \?/g),
    ].map(match => match[1]);
    if (fields.length !== compiled.params.length)
      throw new Error(`Unsupported mock predicate: ${compiled.sql}`);
    return fields.every(
      (field, index) => row[field] === compiled.params[index]
    );
  }
  function connection(inTransaction = false): any {
    return {
      select: () => {
        let table: string,
          condition: any,
          limit = Infinity,
          locked = false;
        const query = {
          from: (value: any) => {
            table = getTableName(value);
            return query;
          },
          where: (value: any) => {
            condition = value;
            return query;
          },
          limit: (value: number) => {
            limit = value;
            return query;
          },
          for: (value: string) => {
            if (value !== "update" || !inTransaction)
              throw new Error("Locks require a real mock transaction");
            locked = true;
            return query;
          },
          then: (resolve: any, reject: any) =>
            Promise.resolve()
              .then(async () => {
                if (fake.unavailable) throw new Error("Mock unavailable");
                if (locked) fake.lockReads.push(table);
                const rows = [
                  ...(table === "users" ? fake.users : fake.records).values(),
                ]
                  .filter(row => matching(condition, row))
                  .slice(0, limit);
                const result = structuredClone(rows);
                if (table === "appRecords" && rows[0]) {
                  if (fake.failReadKind === rows[0].kind)
                    throw new Error("Mock PRIVATE read failure");
                  await fake.recordReadHook?.(rows[0].kind, rows[0].id, locked);
                }
                if (table === "users") fake.userReadHook?.();
                return result;
              })
              .then(resolve, reject),
        };
        return query;
      },
      insert: (tableValue: any) => ({
        values: (value: any) => {
          const table = getTableName(tableValue);
          const execute = async (upsert = false) => {
            if (
              fake.unavailable ||
              (fake.failKind !== undefined && fake.failKind === value.kind)
            )
              throw new Error("Mock write failure with PRIVATE diagnostic");
            fake.writes.push(`${table}/${value.kind ?? "user"}`);
            if (table === "users") {
              if (!inTransaction)
                throw new Error("User insertion must be transactional");
              if (
                [...fake.users.values()].some(
                  row => row.openId === value.openId
                )
              )
                throw duplicate();
              const id = fake.nextUser++,
                now = new Date();
              fake.users.set(
                id,
                structuredClone({
                  id,
                  role: "user",
                  createdAt: now,
                  updatedAt: now,
                  lastSignedIn: now,
                  ...value,
                })
              );
              return [{ id }];
            }
            if (fake.records.has(value.id)) {
              if (upsert) return [];
              throw duplicate();
            }
            fake.records.set(
              value.id,
              structuredClone({ revision: 1, updatedAt: new Date(), ...value })
            );
            return [];
          };
          return {
            then: (resolve: any, reject: any) =>
              execute().then(resolve, reject),
            onDuplicateKeyUpdate: () => execute(true),
            $returningId: () => execute(),
          };
        },
      }),
      update: (tableValue: any) => ({
        set: (values: any) => ({
          where: async (condition: any) => {
            if (!inTransaction)
              throw new Error("Authentication updates must be transactional");
            const table = getTableName(tableValue),
              rows: Map<any, any> =
                table === "users" ? fake.users : fake.records;
            for (const [id, row] of rows)
              if (matching(condition, row)) {
                if (
                  fake.unavailable ||
                  (fake.failKind && fake.failKind === row.kind)
                )
                  throw new Error("Mock PRIVATE update failure");
                fake.writes.push(`${table}/${row.kind ?? "user"}`);
                const patch = {
                  ...values,
                  ...(values.revision ? { revision: row.revision + 1 } : {}),
                };
                rows.set(id, structuredClone({ ...row, ...patch }));
              }
          },
        }),
      }),
      transaction: async (fn: any) => {
        if (fake.unavailable) throw new Error("Mock unavailable");
        let release!: () => void;
        const previous = fake.tail;
        fake.tail = new Promise<void>(resolve => {
          release = resolve;
        });
        await previous;
        fake.transactionStarts++;
        const records = structuredClone(fake.records),
          users = structuredClone(fake.users);
        const writeStart = fake.writes.length;
        let result: any;
        try {
          const failure = fake.transientFailures.shift();
          if (failure)
            throw Object.assign(new Error("Mock rollback"), { code: failure });
          result = await fn(connection(true));
        } catch (error) {
          fake.records = records;
          // An external committed writer is not part of THIS rollback snapshot.
          for (const [id, row] of fake.concurrentCommits)
            fake.records.set(id, structuredClone(row));
          fake.concurrentCommits.clear();
          fake.users = users;
          fake.rollbacks++;
          throw error;
        } finally {
          release();
        }
        // Committed rows are visible while a response is deliberately delayed.
        await fake.commitHook?.(fake.writes.slice(writeStart));
        return result;
      },
    };
  }
  return { database: () => connection() };
});

import {
  authenticateMemberSession,
  registerMemberAuthRoutes,
  revokeMemberSession,
} from "./features/member-auth";
import {
  AUTH_KINDS,
  chargeAttempts,
  firebaseIdentityId,
  firebaseSubjectHash,
  sessionId,
  firebaseAccount,
  lookupSession,
  revokeStoredSession,
} from "./features/member-auth-storage";
import {
  CSRF_COOKIE,
  SESSION_COOKIE,
  digest,
  randomToken,
  SESSION_MS,
} from "./features/member-auth-security";
import {
  FIREBASE_CERTS_ENDPOINT,
  FIREBASE_LOOKUP_ENDPOINT,
  FIREBASE_REMOTE_LIMITS,
  firebaseConfiguration,
  verifyFirebaseIdToken,
} from "./features/member-auth-firebase";

let server: Server, origin: string;
let testClock = Date.now();
let signing: Awaited<ReturnType<typeof importPKCS8>>;
let otherSigning: Awaited<ReturnType<typeof generateKeyPair>>;
let certificate: string, temporary: string;
let realFetch: typeof fetch;
type RemoteMode =
  | "ok"
  | "redirect"
  | "oversize"
  | "declaredOversize"
  | "malformed"
  | "throw"
  | "hang"
  | "streamHang";
let certMode: RemoteMode, lookupMode: RemoteMode;
let certificateOverride: unknown;
let accountPatch: Record<string, unknown>;
let lookupOverride: unknown;
let providerLookupHook: (() => Promise<void>) | undefined;
let cacheControl: string;
let providerCalls: {
  url: string;
  redirect?: string;
  method?: string;
  body?: string;
  signal?: AbortSignal | null;
}[];
const webConfig = {
  apiKey: `AIza${"a".repeat(35)}`,
  authDomain: "respawn-test.firebaseapp.com",
  projectId: "respawn-test",
  appId: "1:123456789:web:0123456789abcdef012345",
};
const envKeys = [
  "RESPAWN_FIREBASE_WEB_CONFIG",
  "MANUS_PROJECT_ID",
  "MANUS_JWT_SECRET",
  "MANUS_OAUTH_API_URL",
  "MANUS_OAUTH_PORTAL_URL",
];
const originalEnv = Object.fromEntries(
  envKeys.map(key => [key, process.env[key]])
);
function configure() {
  process.env.RESPAWN_FIREBASE_WEB_CONFIG = JSON.stringify(webConfig);
}
function baseClaims(): JWTPayload {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: `https://securetoken.google.com/${webConfig.projectId}`,
    aud: webConfig.projectId,
    sub: "verified-firebase-uid",
    email: "Member@Outlook.com",
    email_verified: true,
    name: "Real 🎮 member",
    iat: now,
    auth_time: now - 60,
    exp: now + 3600,
    firebase: { sign_in_provider: "password" },
  };
}
async function sign(
  payload = baseClaims(),
  key = signing,
  header: Record<string, unknown> = {}
) {
  return new SignJWT(payload)
    .setProtectedHeader({ alg: "RS256", kid: "firebase-test-key", ...header })
    .sign(key);
}
function remoteResponse(
  mode: RemoteMode,
  value: unknown,
  init?: RequestInit
): Response | Promise<Response> {
  if (mode === "throw")
    throw new Error("PRIVATE provider PASSWORD TOKEN diagnostic");
  if (mode === "redirect")
    return new Response("", {
      status: 302,
      headers: { Location: "https://evil.invalid" },
    });
  if (mode === "oversize") return new Response("x".repeat(65 * 1024));
  if (mode === "declaredOversize")
    return new Response("{}", { headers: { "Content-Length": "1000000" } });
  if (mode === "malformed") return new Response("not JSON");
  if (mode === "hang") return new Promise<Response>(() => {}); // deliberately ignores AbortSignal
  if (mode === "streamHang")
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("{"));
        },
      })
    );
  return new Response(JSON.stringify(value), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": cacheControl,
    },
  });
}
beforeAll(async () => {
  temporary = mkdtempSync(join(tmpdir(), "respawn-firebase-auth-"));
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "2",
      "-subj",
      "/CN=local-test-only",
      "-keyout",
      join(temporary, "key.pem"),
      "-out",
      join(temporary, "cert.pem"),
    ],
    { stdio: "ignore" }
  );
  certificate = readFileSync(join(temporary, "cert.pem"), "utf8");
  signing = await importPKCS8(
    readFileSync(join(temporary, "key.pem"), "utf8"),
    "RS256"
  );
  otherSigning = await generateKeyPair("RS256");
  realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: any, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith(origin + "/")) return realFetch(input, init);
    if (
      url !== FIREBASE_CERTS_ENDPOINT &&
      !url.startsWith(FIREBASE_LOOKUP_ENDPOINT + "?key=")
    )
      throw new Error("Tests forbid all unexpected remote requests");
    providerCalls.push({
      url,
      redirect: init?.redirect,
      method: init?.method,
      body: init?.body?.toString(),
      signal: init?.signal,
    });
    if (url === FIREBASE_CERTS_ENDPOINT)
      return remoteResponse(
        certMode,
        certificateOverride ?? { "firebase-test-key": certificate },
        init
      );
    const request = JSON.parse(init!.body!.toString());
    const proof = decodeJwt(request.idToken);
    await providerLookupHook?.();
    const account = {
      localId: proof.sub,
      email: proof.email,
      emailVerified: true,
      disabled: false,
      validSince: "0",
      providerUserInfo: [
        { providerId: (proof.firebase as any)?.sign_in_provider },
      ],
      passwordHash: "NEVER_STORE_PASSWORD_HASH",
      salt: "NEVER_STORE_PROVIDER_SALT",
      refreshToken: "NEVER_STORE_REFRESH_TOKEN",
      ...accountPatch,
    };
    return remoteResponse(
      lookupMode,
      lookupOverride ?? { users: [account] },
      init
    );
  });
  const app = express();
  registerMemberAuthRoutes(app);
  app.use(express.json({ limit: "50mb" })); // prove dedicated auth parser still applies
  app.get("/test/member", async (req, res) => {
    try {
      res.json(await authenticateMemberSession(req));
    } catch (error) {
      res
        .status((error as any).statusCode ?? 500)
        .json({ error: (error as Error).message });
    }
  });
  app.post("/test/revoke", async (req, res) => {
    try {
      await revokeMemberSession(req, res);
      res.json({ ok: true });
    } catch (error) {
      res
        .status((error as any).statusCode ?? 500)
        .json({ error: (error as Error).message });
    }
  });
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const key of envKeys) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
  await new Promise<void>((resolve, reject) => {
    server.close(error => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
  rmSync(temporary, { recursive: true, force: true });
});
beforeEach(() => {
  // Keep provider-cache time monotonic across expiry tests, while freezing each
  // test's claim checks so "now + 1" cannot turn valid at a wall-clock boundary.
  testClock = Math.max(testClock, Date.now()) + 1000;
  vi.restoreAllMocks();
  vi.spyOn(Date, "now").mockReturnValue(testClock);
  fake.records.clear();
  fake.concurrentCommits.clear();
  fake.users.clear();
  fake.nextUser = 1;
  fake.tail = Promise.resolve();
  fake.transactionStarts = 0;
  fake.rollbacks = 0;
  fake.lockReads = [];
  fake.writes = [];
  fake.unavailable = false;
  fake.failKind = undefined;
  fake.failReadKind = undefined;
  fake.transientFailures = [];
  fake.userReadHook = undefined;
  fake.recordReadHook = undefined;
  fake.commitHook = undefined;
  for (const key of envKeys) delete process.env[key];
  configure();
  providerCalls = [];
  certMode = "ok";
  lookupMode = "ok";
  cacheControl = "max-age=0";
  certificateOverride = undefined;
  lookupOverride = undefined;
  accountPatch = {};
  providerLookupHook = undefined;
});
async function http(path: string, options: RequestInit = {}) {
  const response = await fetch(origin + path, {
    ...options,
    redirect: "manual",
  });
  const text = await response.text();
  return {
    status: response.status,
    headers: response.headers,
    data: response.headers.get("content-type")?.includes("application/json")
      ? JSON.parse(text)
      : text,
  };
}
function cookiePair(headers: Headers, name: string): string {
  const value = headers
    .getSetCookie()
    .find(cookie => cookie.startsWith(name + "="));
  if (!value) throw new Error(`Expected ${name} cookie`);
  return value.split(";", 1)[0];
}
function records(kind: string) {
  return [...fake.records.values()].filter(row => row.kind === kind);
}
async function csrf() {
  const result = await http("/api/auth/csrf");
  return {
    token: result.data.csrfToken,
    cookie: cookiePair(result.headers, CSRF_COOKIE),
    result,
  };
}
async function exchange(
  body: any,
  proof?: Awaited<ReturnType<typeof csrf>>,
  headers: Record<string, string> = {}
) {
  return http("/api/auth/firebase/session", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(proof ? { Cookie: proof.cookie, "X-Respawn-CSRF": proof.token } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
}
async function enroll(
  payload = baseClaims(),
  extraHeaders: Record<string, string> = {}
) {
  const proof = await csrf();
  const idToken = await sign(payload);
  const result = await exchange({ idToken }, proof, extraHeaders);
  return {
    result,
    proof,
    idToken,
    cookie:
      result.status === 200 ? cookiePair(result.headers, SESSION_COOKIE) : "",
  };
}
async function member(cookie: string) {
  return http("/test/member", {
    headers: {
      Cookie: cookie,
      Authorization: "Bearer legacy-manus-must-not-fallback",
    },
  });
}
async function logout(
  cookie: string,
  proof: Awaited<ReturnType<typeof csrf>>,
  path = "/api/auth/logout"
) {
  return http(path, {
    method: "POST",
    headers: {
      Cookie: `${proof.cookie}; ${cookie}`,
      "X-Respawn-CSRF": proof.token,
    },
  });
}

describe("Firebase public configuration and route boundaries", () => {
  it("truthfully disables Firebase flags when config is absent", async () => {
    delete process.env.RESPAWN_FIREBASE_WEB_CONFIG;
    const result = await http("/api/auth/options");
    expect(result.data).toEqual({
      provider: "firebase",
      firebase: null,
      emailAvailable: false,
      googleAvailable: false,
      manusAvailable: false,
      emailVerificationAvailable: false,
      passwordResetAvailable: false,
    });
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(
      (await exchange({ idToken: await sign() }, await csrf())).status
    ).toBe(503);
    expect(providerCalls).toHaveLength(0);
    expect(fake.writes).toHaveLength(0);
  });
  it("returns only the public whitelist and preserves truthful Manus availability", async () => {
    process.env.RESPAWN_FIREBASE_WEB_CONFIG = JSON.stringify({
      ...webConfig,
      storageBucket: "respawn-test.firebasestorage.app",
      messagingSenderId: "123456789",
      measurementId: "G-TEST",
      databaseURL: "https://respawn-test.firebaseio.com",
    });
    process.env.MANUS_PROJECT_ID = "legacy-project";
    process.env.MANUS_JWT_SECRET = "test-only";
    process.env.MANUS_OAUTH_API_URL = "https://legacy.example";
    process.env.MANUS_OAUTH_PORTAL_URL = "https://portal.example";
    const result = await http("/api/auth/options");
    expect(result.data).toEqual({
      provider: "firebase",
      firebase: webConfig,
      emailAvailable: true,
      googleAvailable: true,
      manusAvailable: true,
      emailVerificationAvailable: true,
      passwordResetAvailable: true,
    });
    expect(JSON.stringify(result.data)).not.toMatch(
      /storageBucket|measurementId|databaseURL|test-only/
    );
    expect(fake.writes).toHaveLength(0);
  });
  it("rejects private credentials, nested objects, malformed or unbounded config, and mismatched/custom domains", async () => {
    const invalid = [
      "{",
      "null",
      "[]",
      "x".repeat(8193),
      ...[
        { projectId: "wrong" },
        { projectId: "Respawn-project" },
        { apiKey: "not-public-key" },
        { appId: "wrong" },
        { authDomain: "other-project.firebaseapp.com" },
        { authDomain: "login.example.com" },
        { private_key: "PRIVATE" },
        { type: "service_account", client_email: "account@example.com" },
        { credentials: { access_token: "PRIVATE" } },
        { serviceAccount: "private" },
        { clientSecret: "secret" },
        { ordinary: { apiKey: "nested" } },
        { storageBucket: "-----BEGIN PRIVATE KEY-----" },
        { apiKey: webConfig.apiKey + " " },
      ].map(patch => JSON.stringify({ ...webConfig, ...patch })),
    ];
    for (const value of invalid) {
      process.env.RESPAWN_FIREBASE_WEB_CONFIG = value;
      expect(firebaseConfiguration()).toBeNull();
      expect((await http("/api/auth/options")).data.firebase).toBeNull();
    }
    expect(fake.writes).toHaveLength(0);
  });
  it("does not mount any password signup/login, direct Google, or fabricated verification routes", async () => {
    for (const [path, method] of [
      ["signup", "POST"],
      ["login", "POST"],
      ["google/start", "GET"],
      ["google/callback", "GET"],
      ["verify-email", "POST"],
      ["reset-password", "POST"],
    ]) {
      expect((await http(`/api/auth/${path}`, { method })).status).toBe(404);
    }
    expect(providerCalls).toHaveLength(0);
    expect(fake.writes).toHaveLength(0);
  });
});

describe("browser-bound CSRF and dedicated request limits", () => {
  it("mints and reuses a Secure HttpOnly host-prefix browser CSRF cookie", async () => {
    const proof = await csrf();
    expect(proof.token).toMatch(/^[\w-]{43}$/);
    const cookie = proof.result.headers.getSetCookie()[0];
    for (const flag of ["HttpOnly", "Secure", "SameSite=None", "Path=/"])
      expect(cookie).toContain(flag);
    expect(cookie).not.toContain("Domain=");
    expect(
      (await http("/api/auth/csrf", { headers: { Cookie: proof.cookie } })).data
        .csrfToken
    ).toBe(proof.token);
    expect((await csrf()).token).not.toBe(proof.token);
    expect(
      (
        await http("/api/auth/csrf", {
          headers: { Cookie: `${CSRF_COOKIE}=%ZZ` },
        })
      ).status
    ).toBe(200);
  });
  it("rejects missing, copied, mismatched, duplicate and cross-site CSRF before fetch or DB", async () => {
    const proof = await csrf(),
      other = await csrf(),
      idToken = await sign();
    const cases: Record<string, string>[] = [
      {},
      { "X-Respawn-CSRF": proof.token },
      { Cookie: proof.cookie },
      { Cookie: proof.cookie, "X-Respawn-CSRF": other.token },
      {
        Cookie: `${proof.cookie}; ${other.cookie}`,
        "X-Respawn-CSRF": proof.token,
      },
      {
        Cookie: proof.cookie,
        "X-Respawn-CSRF": proof.token,
        "Sec-Fetch-Site": "cross-site",
      },
    ];
    for (const headers of cases) {
      expect((await exchange({ idToken }, undefined, headers)).status).toBe(
        403
      );
    }
    expect(providerCalls).toHaveLength(0);
    expect(fake.writes).toHaveLength(0);
  });
  it("rejects unknown fields, missing/nonstring/malformed proofs and tokens over 12KiB", async () => {
    const proof = await csrf(),
      idToken = await sign();
    for (const body of [
      null,
      [],
      {},
      { idToken: "" },
      { idToken: 7 },
      { idToken: "bad" },
      { idToken, name: "admin" },
      { idToken, password: "must-not-reach-provider" },
      { idToken, role: "admin" },
      { idToken: "x".repeat(12 * 1024 + 1) },
    ]) {
      expect((await exchange(body, proof)).status).toBe(400);
    }
    expect(providerCalls).toHaveLength(0);
    expect(fake.writes).toHaveLength(0);
  });
  it("rejects malformed JSON, wrong content types and compressed/oversized bodies before the global parser", async () => {
    const proof = await csrf();
    const headers = {
      Cookie: proof.cookie,
      "X-Respawn-CSRF": proof.token,
      "Content-Type": "application/json",
    };
    const malformed = await http("/api/auth/firebase/session", {
      method: "POST",
      headers,
      body: "{",
    });
    expect(malformed.status).toBe(400);
    expect(malformed.data).toEqual({ error: "Invalid account details." });
    expect(malformed.headers.get("cache-control")).toBe("private, no-store");
    expect(
      (
        await http("/api/auth/firebase/session", {
          method: "POST",
          headers: { ...headers, "Content-Type": "text/plain" },
          body: "{}",
        })
      ).status
    ).toBe(400);
    expect(
      (await exchange({ idToken: "x".repeat(17 * 1024) }, proof)).status
    ).toBe(413);
    expect(
      (
        await http("/api/auth/firebase/session", {
          method: "POST",
          headers: { ...headers, "Content-Encoding": "gzip" },
          body: "{}",
        })
      ).status
    ).toBe(415);
    expect(fake.writes).toHaveLength(0);
  });
  it("enforces streamed body limits without Content-Length", async () => {
    const proof = await csrf();
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            JSON.stringify({ idToken: "x".repeat(17 * 1024) })
          )
        );
        controller.close();
      },
    });
    const result = await http("/api/auth/firebase/session", {
      method: "POST",
      headers: {
        Cookie: proof.cookie,
        "X-Respawn-CSRF": proof.token,
        "Content-Type": "application/json",
      },
      body,
      duplex: "half",
    } as RequestInit);
    expect(result.status).toBe(413);
    expect(fake.writes).toHaveLength(0);
  });
});

describe("real RS256 X509 verification, exact Firebase claims, and live account checks", () => {
  it.each(["password", "google.com"])(
    "accepts an actual signed %s proof, looks up the exact account, and creates a bounded session",
    async provider => {
      const payload = {
        ...baseClaims(),
        firebase: { sign_in_provider: provider },
      };
      const { result, cookie, idToken } = await enroll(payload);
      expect(result.status).toBe(200);
      expect(result.data).toEqual({ ok: true, expiresAt: payload.exp! * 1000 });
      expect((await member(cookie)).data).toMatchObject({
        name: "Real 🎮 member",
        email: "member@outlook.com",
        role: "user",
        loginMethod: "respawn-firebase",
      });
      const lookup = providerCalls.find(call =>
        call.url.startsWith(FIREBASE_LOOKUP_ENDPOINT)
      )!;
      expect(lookup.url).toBe(
        `${FIREBASE_LOOKUP_ENDPOINT}?key=${webConfig.apiKey}`
      );
      expect(lookup.method).toBe("POST");
      expect(JSON.parse(lookup.body!)).toEqual({ idToken });
      expect(providerCalls[0].url).toBe(FIREBASE_CERTS_ENDPOINT);
      for (const call of providerCalls) {
        expect(call.redirect).toBe("error");
        expect(call.signal).toBeInstanceOf(AbortSignal);
      }
    }
  );
  it("denies unverified Firebase registration with 403 before accounts lookup or any app write", async () => {
    for (const verified of [false, "true", null]) {
      const { result } = await enroll({
        ...baseClaims(),
        email_verified: verified,
      });
      expect(result.status).toBe(403);
    }
    expect(
      providerCalls.filter(call =>
        call.url.startsWith(FIREBASE_LOOKUP_ENDPOINT)
      )
    ).toHaveLength(0);
    expect(fake.writes).toHaveLength(0);
    expect(fake.users.size).toBe(0);
  });
  it("rejects wrong signature, algorithm, missing/wrong key ID before account lookup", async () => {
    const proof = await csrf();
    const hmac = await new SignJWT(baseClaims())
      .setProtectedHeader({ alg: "HS256", kid: "firebase-test-key" })
      .sign(new Uint8Array(32));
    const tokens = [
      await sign(baseClaims(), otherSigning.privateKey),
      hmac,
      await sign(baseClaims(), signing, { kid: "wrong-key" }),
      await sign(baseClaims(), signing, { kid: undefined }),
      await sign(baseClaims(), signing, {
        kid: "https://evil.invalid/key",
        jku: "https://evil.invalid",
      }),
    ];
    for (const idToken of tokens)
      expect((await exchange({ idToken }, proof)).status).toBe(401);
    expect(
      providerCalls.every(call => call.url === FIREBASE_CERTS_ENDPOINT)
    ).toBe(true);
    expect(fake.writes).toHaveLength(0);
  });
  it("rejects wrong project, ambiguous audience, issuer, time, UID, email, and unsupported provider", async () => {
    const now = Math.floor(Date.now() / 1000),
      proof = await csrf();
    const invalid: Record<string, unknown>[] = [
      { aud: "other-project" },
      { aud: [webConfig.projectId] },
      { aud: [webConfig.projectId, "other-project"] },
      { iss: "https://accounts.google.com" },
      { iss: "https://securetoken.google.com/other-project" },
      { exp: now - 1 },
      { exp: "future" },
      { exp: 0 },
      { exp: now },
      { iat: now + 1 },
      { iat: -1 },
      { iat: 1.5 },
      { auth_time: now + 1 },
      { auth_time: "past" },
      { auth_time: -1 },
      { auth_time: now, iat: now - 1 },
      { sub: "" },
      { sub: " " },
      { sub: "x".repeat(129) },
      { sub: "bad\u0000uid" },
      { sub: 123 },
      { email: "bad" },
      { email: "two@@example.com" },
      { email: "a".repeat(255) + "@example.com" },
      { firebase: { sign_in_provider: "anonymous" } },
      { firebase: { sign_in_provider: "phone" } },
      { firebase: null },
    ];
    for (const patch of invalid)
      expect(
        (
          await exchange(
            {
              idToken: await sign({ ...baseClaims(), ...patch } as JWTPayload),
            },
            proof
          )
        ).status
      ).toBe(401);
    expect(
      providerCalls.filter(call =>
        call.url.startsWith(FIREBASE_LOOKUP_ENDPOINT)
      )
    ).toHaveLength(0);
    expect(fake.writes).toHaveLength(0);
  });
  it("requires every security claim and never issues an app session from omitted identity evidence", async () => {
    const proof = await csrf();
    for (const field of [
      "iss",
      "aud",
      "exp",
      "iat",
      "auth_time",
      "sub",
      "email",
      "email_verified",
      "firebase",
    ]) {
      const payload = baseClaims();
      delete payload[field];
      expect(
        (await exchange({ idToken: await sign(payload) }, proof)).status
      ).toBe(401);
    }
    expect(fake.writes).toHaveLength(0);
  });
  it("supports a 128-character UID and sanitizes provider name without accepting client names", async () => {
    const { result } = await enroll({
      ...baseClaims(),
      sub: "u".repeat(128),
      name: "<script>admin</script>",
    });
    expect(result.status).toBe(200);
    expect([...fake.users.values()][0].name).toBe("Respawn member");
    expect(JSON.stringify([...fake.records.values()])).not.toContain(
      "u".repeat(128)
    );
  });
  it("denies disabled, unverified, revoked or mismatched live accounts before all DB writes", async () => {
    const authTime = baseClaims().auth_time as number;
    for (const patch of [
      { disabled: true },
      { disabled: "false" },
      { emailVerified: false },
      { localId: "other-uid" },
      { email: "member@outlook.com" },
      { email: "other@example.com" },
      { validSince: String(authTime + 1) },
      { validSince: "NaN" },
      { validSince: -1 },
      { validSince: undefined },
      { validSince: "9".repeat(17) },
      { providerUserInfo: [{ providerId: "phone" }] },
      { providerUserInfo: [] },
    ]) {
      accountPatch = patch;
      expect((await enroll()).result.status).toBe(403);
    }
    expect(fake.writes).toHaveLength(0);
    expect(fake.users.size).toBe(0);
  });
  it("accepts validSince equal to auth_time and checks the actual linked sign-in provider", async () => {
    const payload = baseClaims();
    accountPatch = {
      validSince: String(payload.auth_time),
      providerUserInfo: [
        { providerId: "google.com" },
        { providerId: "password" },
      ],
    };
    expect((await enroll(payload)).result.status).toBe(200);
  });
  it("rejects missing, duplicate or malformed account lookup responses without persisting any proof", async () => {
    for (const value of [
      {},
      { users: [] },
      { users: [{}, {}] },
      { users: [null] },
      { users: "wrong" },
      [],
    ]) {
      lookupOverride = value;
      expect((await enroll()).result.status).toBe(401);
    }
    expect(fake.writes).toHaveLength(0);
  });
  it("never stores provider JWT, UID, passwordHash, refreshToken, salt, or raw native cookie", async () => {
    const { result, idToken, cookie } = await enroll();
    expect(result.status).toBe(200);
    const persisted = JSON.stringify([...fake.records.values()]);
    for (const privateValue of [
      idToken,
      baseClaims().sub!,
      "NEVER_STORE_PASSWORD_HASH",
      "NEVER_STORE_PROVIDER_SALT",
      "NEVER_STORE_REFRESH_TOKEN",
      cookie.split("=")[1],
    ])
      expect(persisted).not.toContain(privateValue);
    expect(persisted).not.toMatch(
      /passwordHash|refreshToken|idToken"|emailVerified/
    );
    const session = records(AUTH_KINDS.session)[0];
    expect(Object.keys(session.payload).sort()).toEqual(
      [
        "id",
        "familyId",
        "userId",
        "provider",
        "projectId",
        "subjectHash",
        "authTime",
        "idTokenExpiresAt",
        "createdAt",
        "expiresAt",
        "revokedAt",
      ].sort()
    );
    const family = records(AUTH_KINDS.sessionFamily)[0];
    expect(family.id).toBe(session.payload.familyId);
    expect(family.id).toMatch(/^member-session-family:[a-f0-9]{64}$/);
    expect(Object.keys(family.payload).sort()).toEqual(
      [
        "id",
        "userId",
        "provider",
        "projectId",
        "subjectHash",
        "createdAt",
        "revokedAt",
      ].sort()
    );
    expect(family.payload).toMatchObject({
      provider: session.payload.provider,
      projectId: session.payload.projectId,
      subjectHash: session.payload.subjectHash,
      userId: session.payload.userId,
      revokedAt: null,
    });
    expect(result.data).not.toHaveProperty("idToken");
    expect(result.data).not.toHaveProperty("session");
  });
});

describe("transactional member identity and durable throttles", () => {
  it("concurrent exchanges create one randomized member/mapping with real locked Drizzle predicates", async () => {
    const proof = await csrf(),
      idToken = await sign();
    const results = await Promise.all([
      exchange({ idToken }, proof),
      exchange({ idToken }, proof),
    ]);
    expect(results.map(result => result.status)).toEqual([200, 200]);
    expect(fake.users.size).toBe(1);
    expect(records(AUTH_KINDS.firebaseIdentity)).toHaveLength(1);
    expect(records(AUTH_KINDS.session)).toHaveLength(2);
    expect(fake.lockReads.length).toBeGreaterThanOrEqual(6);
    expect([...fake.users.values()][0].openId).toMatch(
      /^respawn:[a-f0-9-]{36}$/
    );
    expect([...fake.users.values()][0].role).toBe("user");
  });
  it("preserves mapped numeric IDs on renewal and never merges/promotes same-email Manus or Firebase accounts", async () => {
    fake.users.set(55, {
      id: 55,
      openId: "legacy-manus-owner",
      name: "Original",
      email: "member@outlook.com",
      loginMethod: "google",
      role: "admin",
    });
    const original = structuredClone(fake.users.get(55));
    const first = await enroll();
    const id = (await member(first.cookie)).data.id;
    const second = await enroll();
    expect((await member(second.cookie)).data.id).toBe(id);
    const third = await enroll({
      ...baseClaims(),
      sub: "another-firebase-uid",
    });
    expect((await member(third.cookie)).data.id).not.toBe(id);
    expect(fake.users.size).toBe(3);
    expect(fake.users.get(55)).toEqual(original);
    expect(
      [...fake.users.values()]
        .filter(user => user.id !== 55)
        .every(user => user.role === "user")
    ).toBe(true);
  });
  it("project/UID framing isolates identical UIDs across projects", () => {
    expect(firebaseSubjectHash("project-a", "uid")).not.toBe(
      firebaseSubjectHash("project-b", "uid")
    );
    expect(firebaseSubjectHash("ab", "c")).not.toBe(
      firebaseSubjectHash("a", "bc")
    );
    expect(
      firebaseIdentityId(firebaseSubjectHash(webConfig.projectId, "uid"))
    ).not.toContain("uid");
  });
  it("rolls back user, mapping and session atomically when session persistence fails", async () => {
    fake.failKind = AUTH_KINDS.session;
    const { result } = await enroll();
    expect(result.status).toBe(503);
    expect(JSON.stringify(result.data)).not.toContain("PRIVATE");
    expect(
      result.headers
        .getSetCookie()
        .some(value => value.startsWith(SESSION_COOKIE))
    ).toBe(false);
    expect(fake.users.size).toBe(0);
    expect(records(AUTH_KINDS.firebaseIdentity)).toHaveLength(0);
    expect(records(AUTH_KINDS.session)).toHaveLength(0);
    expect(fake.rollbacks).toBe(1);
    expect(records(AUTH_KINDS.throttle)).toHaveLength(2);
  });
  it("rejects corrupted mappings to an existing Manus ID without modifying that member", async () => {
    const first = await enroll();
    const row = records(AUTH_KINDS.firebaseIdentity)[0];
    fake.users.set(55, {
      id: 55,
      openId: "legacy",
      role: "admin",
      loginMethod: "google",
      email: "same@example.com",
    });
    row.payload.userId = 55;
    const original = structuredClone(fake.users.get(55));
    expect((await enroll()).result.status).toBe(401);
    expect(fake.users.get(55)).toEqual(original);
    expect((await member(first.cookie)).status).toBe(401);
  });
  it("rotates and durably revokes the old native cookie during successful exchange", async () => {
    const first = await enroll();
    const result = await exchange({ idToken: await sign() }, first.proof, {
      Cookie: `${first.proof.cookie}; ${first.cookie}`,
    });
    expect(result.status).toBe(200);
    const nextCookie = cookiePair(result.headers, SESSION_COOKIE);
    expect(nextCookie).not.toBe(first.cookie);
    expect((await member(first.cookie)).status).toBe(401);
    expect((await member(nextCookie)).status).toBe(200);
    expect(
      records(AUTH_KINDS.session).filter(row => row.payload.revokedAt !== null)
    ).toHaveLength(1);
  });
  it("durably limits verified project/UID charges across peers and ignores forwarded peer spoofing", async () => {
    const hash = firebaseSubjectHash(webConfig.projectId, "limited-uid");
    const results = await Promise.all(
      Array.from({ length: 16 }, (_, i) =>
        chargeAttempts(`peer-${i}`, hash).then(
          () => "allowed",
          error => error.status
        )
      )
    );
    expect(results.filter(value => value === "allowed")).toHaveLength(12);
    expect(results.filter(value => value === 429)).toHaveLength(4);
    expect(
      records(AUTH_KINDS.throttle).find(row => row.id.endsWith(digest(hash)))!
        .payload.attempts
    ).toBe(13);
    for (let i = 0; i < 12; i++)
      await chargeAttempts(
        "another-peer",
        firebaseSubjectHash(webConfig.projectId, baseClaims().sub!)
      );
    const result = (
      await enroll(baseClaims(), { "X-Forwarded-For": "1.2.3.4" })
    ).result;
    expect(result.status).toBe(429);
    expect(result.headers.get("retry-after")).toBe("900");
    expect(
      records(AUTH_KINDS.throttle).some(row =>
        row.id.endsWith(digest("1.2.3.4"))
      )
    ).toBe(false);
    expect(fake.users.size).toBe(0);
  });
  it("resets time-window limits and enforces 50 verified charges per socket peer", async () => {
    for (let i = 0; i < 50; i++)
      await chargeAttempts("shared-peer", `hash-${i}`);
    await expect(
      chargeAttempts("shared-peer", "new-hash")
    ).rejects.toMatchObject({ status: 429 });
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 15 * 60 * 1000 + 1);
    await expect(
      chargeAttempts("shared-peer", "new-hash")
    ).resolves.toBeUndefined();
  });
  it("retries only bounded deadlock/lock-wait failures and fails closed on unrelated DB failure", async () => {
    fake.transientFailures = ["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"];
    await expect(chargeAttempts("peer", "subject")).resolves.toBeUndefined();
    expect(fake.transactionStarts).toBe(3);
    expect(fake.rollbacks).toBe(2);
    fake.transientFailures = ["ER_NO_SUCH_TABLE"];
    await expect(chargeAttempts("peer", "subject")).rejects.toMatchObject({
      code: "ER_NO_SUCH_TABLE",
    });
    fake.unavailable = true;
    expect((await enroll()).result.status).toBe(503);
  });
});

describe("native lease expiry, current mappings, and durable CSRF logout", () => {
  it("returns null only for absent native cookies, never accepts bearer or malformed/duplicate native proofs", async () => {
    expect((await http("/test/member")).data).toBeNull();
    expect(
      (
        await http("/test/member", {
          headers: { Authorization: `Bearer ${await sign()}` },
        })
      ).data
    ).toBeNull();
    expect(
      await authenticateMemberSession({ headers: {} } as Request)
    ).toBeNull();
    for (const cookie of [
      `${SESSION_COOKIE}=`,
      SESSION_COOKIE,
      `${SESSION_COOKIE}=bad`,
      `${SESSION_COOKIE}=%ZZ`,
      `${SESSION_COOKIE}=${randomToken()}`,
      `${SESSION_COOKIE}=${randomToken()}; ${SESSION_COOKIE}=${randomToken()}`,
    ]) {
      expect((await member(cookie)).status).toBe(401);
    }
  });
  it("caps native cookie/session expiry at min(proof exp, now + one hour)", async () => {
    const now = Date.now();
    const long = await enroll({
      ...baseClaims(),
      exp: Math.floor(now / 1000) + 7200,
    });
    expect(long.result.status).toBe(200);
    const longRow = records(AUTH_KINDS.session)[0].payload;
    expect(longRow.expiresAt).toBe(longRow.createdAt + SESSION_MS);
    const short = await enroll({
      ...baseClaims(),
      exp: Math.floor(now / 1000) + 60,
    });
    expect(short.result.data.expiresAt).toBe(
      (Math.floor(now / 1000) + 60) * 1000
    );
    const rawCookie = short.result.headers
      .getSetCookie()
      .find(value => value.startsWith(SESSION_COOKIE))!;
    for (const flag of ["HttpOnly", "Secure", "SameSite=None", "Path=/"])
      expect(rawCookie).toContain(flag);
    const maxAge = Number(rawCookie.match(/Max-Age=(\d+)/)![1]);
    expect(maxAge).toBeLessThanOrEqual(60);
    vi.spyOn(Date, "now").mockReturnValue(short.result.data.expiresAt);
    expect((await member(short.cookie)).status).toBe(401);
  });
  it("invalidates leases on missing/changed configuration, deleted or incompatible member, or changed mapping", async () => {
    const { cookie } = await enroll();
    const row = records(AUTH_KINDS.session)[0];
    const mapping = records(AUTH_KINDS.firebaseIdentity)[0];
    const user = fake.users.get(row.payload.userId);
    delete process.env.RESPAWN_FIREBASE_WEB_CONFIG;
    expect((await member(cookie)).status).toBe(401);
    process.env.RESPAWN_FIREBASE_WEB_CONFIG = JSON.stringify({
      ...webConfig,
      projectId: "other-project",
      authDomain: "other-project.firebaseapp.com",
    });
    expect((await member(cookie)).status).toBe(401);
    configure();
    user.loginMethod = "respawn-email";
    expect((await member(cookie)).status).toBe(401);
    user.loginMethod = "respawn-firebase";
    const openId = user.openId;
    user.openId = "legacy-manus";
    expect((await member(cookie)).status).toBe(401);
    user.openId = openId;
    mapping.payload.userId = 999;
    expect((await member(cookie)).status).toBe(401);
    mapping.payload.userId = user.id;
    fake.users.delete(user.id);
    expect((await member(cookie)).status).toBe(401);
  });
  it("rejects revoked/tampered sessions and rechecks revocation after user lookup", async () => {
    const { cookie } = await enroll();
    const row = records(AUTH_KINDS.session)[0];
    const initial = structuredClone(row.payload);
    for (const patch of [
      { revokedAt: Date.now() },
      { expiresAt: Date.now() - 1 },
      { expiresAt: initial.createdAt + SESSION_MS + 1 },
      { idTokenExpiresAt: Math.floor(Date.now() / 1000) - 1 },
      { authTime: "bad" },
      { subjectHash: "bad" },
      { provider: "google" },
    ]) {
      row.payload = { ...initial, ...patch };
      expect((await member(cookie)).status).toBe(401);
    }
    row.payload = initial;
    fake.userReadHook = () => {
      row.payload.revokedAt = Date.now();
    };
    expect((await member(cookie)).status).toBe(401);
  });
  it("requires native CSRF, but allows legacy-only shared revocation without native CSRF", async () => {
    const { cookie, proof } = await enroll();
    expect(
      (
        await http("/test/revoke", {
          method: "POST",
          headers: { Cookie: cookie },
        })
      ).status
    ).toBe(403);
    expect(records(AUTH_KINDS.session)[0].payload.revokedAt).toBeNull();
    expect((await http("/test/revoke", { method: "POST" })).status).toBe(200);
    expect((await http("/api/auth/logout", { method: "POST" })).status).toBe(
      403
    );
    expect((await logout(cookie, proof, "/test/revoke")).status).toBe(200);
  });
  it("durably revokes REST logout before success and clears only its own secure cookies, idempotently", async () => {
    const { cookie, proof } = await enroll();
    const revoked = await logout(cookie, proof);
    expect(revoked.status).toBe(200);
    expect(revoked.data).toEqual({ ok: true });
    expect(records(AUTH_KINDS.session)[0].payload.revokedAt).toEqual(
      expect.any(Number)
    );
    expect(revoked.headers.getSetCookie()).toHaveLength(2);
    for (const name of [SESSION_COOKIE, CSRF_COOKIE]) {
      const clear = revoked.headers
        .getSetCookie()
        .find(value => value.startsWith(name))!;
      for (const flag of [
        "HttpOnly",
        "Secure",
        "SameSite=None",
        "Path=/",
        "Expires=Thu, 01 Jan 1970",
      ])
        expect(clear).toContain(flag);
      expect(clear).not.toContain("Domain=");
    }
    expect((await member(cookie)).status).toBe(401);
    expect((await logout(cookie, proof)).status).toBe(200);
  });
  it("does not claim successful durable revocation on DB outage or switch an invalid native lease to Manus", async () => {
    const { cookie, proof } = await enroll();
    fake.unavailable = true;
    expect((await member(cookie)).status).toBe(401);
    const result = await logout(cookie, proof);
    expect(result.status).toBe(503);
    expect(result.headers.getSetCookie()).toHaveLength(2);
    expect(records(AUTH_KINDS.session)[0].payload.revokedAt).toBeNull();
    expect(JSON.stringify(result.data)).not.toContain("PRIVATE");
  });
  it("allows CSRF logout of expired leases and rejects duplicate/malformed native-cookie revocation", async () => {
    const { cookie, proof } = await enroll();
    vi.spyOn(Date, "now").mockReturnValue(
      records(AUTH_KINDS.session)[0].payload.expiresAt
    );
    expect((await logout(cookie, proof)).status).toBe(200);
    for (const malformed of [
      `${SESSION_COOKIE}=bad`,
      `${SESSION_COOKIE}=%ZZ`,
      `${cookie}; ${cookie}`,
    ]) {
      expect((await logout(malformed, proof, "/test/revoke")).status).toBe(401);
    }
  });
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => {
    resolve = done;
  });
  return { promise, resolve };
}
function nativeToken(cookie: string) {
  return cookie.slice(SESSION_COOKIE.length + 1);
}
async function renew(
  first: Awaited<ReturnType<typeof enroll>>,
  cookie = first.cookie,
  payload = baseClaims()
) {
  return exchange({ idToken: await sign(payload) }, first.proof, {
    Cookie: `${first.proof.cookie}; ${cookie}`,
  });
}

describe("session-family logout/renewal interleavings", () => {
  it("rejects a verified exchange delayed until after logout(S), without issuing a late cookie or new family", async () => {
    const first = await enroll();
    const entered = deferred(),
      release = deferred();
    providerLookupHook = async () => {
      entered.resolve();
      await release.promise;
    };
    const pending = renew(first);
    await entered.promise;
    try {
      expect((await logout(first.cookie, first.proof)).status).toBe(200);
      expect(records(AUTH_KINDS.sessionFamily)[0].payload.revokedAt).toEqual(
        expect.any(Number)
      );
    } finally {
      release.resolve();
    }
    const late = await pending;
    expect(late.status).toBe(401);
    expect(late.headers.getSetCookie()).toHaveLength(0);
    expect(records(AUTH_KINDS.session)).toHaveLength(1);
    expect(records(AUTH_KINDS.sessionFamily)).toHaveLength(1);
    expect((await member(first.cookie)).status).toBe(401);
  });
  it("logout(S) invalidates T committed by rotation even when T's Set-Cookie arrives after logout", async () => {
    const first = await enroll();
    const committed = deferred(),
      release = deferred();
    fake.commitHook = async writes => {
      if (!writes.includes(`appRecords/${AUTH_KINDS.session}`)) return;
      fake.commitHook = undefined;
      committed.resolve();
      await release.promise;
    };
    const pending = renew(first);
    await committed.promise;
    try {
      const sessions = records(AUTH_KINDS.session);
      expect(sessions).toHaveLength(2);
      expect(sessions[0].payload.familyId).toBe(sessions[1].payload.familyId);
      expect(sessions[0].payload.revokedAt).toEqual(expect.any(Number));
      expect(sessions[1].payload.revokedAt).toBeNull();
      expect((await logout(first.cookie, first.proof)).status).toBe(200);
    } finally {
      release.resolve();
    }
    const late = await pending;
    expect(late.status).toBe(200);
    const lateCookie = cookiePair(late.headers, SESSION_COOKIE);
    expect((await member(lateCookie)).status).toBe(401);
    expect((await member(first.cookie)).status).toBe(401);
    expect((await renew(first, lateCookie)).status).toBe(401);
    expect(records(AUTH_KINDS.session)).toHaveLength(2);
  });
  it("revokes every session in the family via retired S, but never an independent same-UID family", async () => {
    const first = await enroll(),
      independent = await enroll();
    const second = cookiePair((await renew(first)).headers, SESSION_COOKIE);
    const third = cookiePair(
      (await renew(first, second)).headers,
      SESSION_COOKIE
    );
    const sharedId = fake.records.get(sessionId(nativeToken(first.cookie)))
      .payload.familyId;
    expect(
      fake.records.get(sessionId(nativeToken(third))).payload.familyId
    ).toBe(sharedId);
    expect(
      fake.records.get(sessionId(nativeToken(independent.cookie))).payload
        .familyId
    ).not.toBe(sharedId);
    expect((await member(third)).status).toBe(200);
    expect((await logout(first.cookie, first.proof)).status).toBe(200);
    for (const cookie of [first.cookie, second, third])
      expect((await member(cookie)).status).toBe(401);
    expect((await member(independent.cookie)).status).toBe(200);
    const newLogin = await enroll();
    expect(newLogin.result.status).toBe(200);
    expect((await member(newLogin.cookie)).status).toBe(200);
    expect(
      fake.records.get(sessionId(nativeToken(newLogin.cookie))).payload.familyId
    ).not.toBe(sharedId);
    expect((await logout(first.cookie, first.proof)).status).toBe(200);
    expect((await member(independent.cookie)).status).toBe(200);
    expect((await member(newLogin.cookie)).status).toBe(200);
  });
  it("atomically retires S so concurrent renewals cannot reuse it, without tombstoning the active family", async () => {
    const first = await enroll();
    const results = await Promise.all([renew(first), renew(first)]);
    expect(results.map(result => result.status).sort()).toEqual([200, 401]);
    const activeCookie = cookiePair(
      results.find(result => result.status === 200)!.headers,
      SESSION_COOKIE
    );
    expect((await member(activeCookie)).status).toBe(200);
    expect((await member(first.cookie)).status).toBe(401);
    expect(records(AUTH_KINDS.sessionFamily)).toHaveLength(1);
    expect(records(AUTH_KINDS.sessionFamily)[0].payload.revokedAt).toBeNull();
  });
  it("locks the family before the current cookie for BOTH rotation and logout", async () => {
    const first = await enroll();
    const locked: string[] = [];
    fake.recordReadHook = (kind, _id, lock) => {
      if (
        lock &&
        [AUTH_KINDS.sessionFamily, AUTH_KINDS.session].includes(kind as any)
      )
        locked.push(kind);
    };
    expect((await renew(first)).status).toBe(200);
    expect(locked).toEqual([AUTH_KINDS.sessionFamily, AUTH_KINDS.session]);
    locked.length = 0;
    expect((await logout(first.cookie, first.proof)).status).toBe(200);
    expect(locked).toEqual([AUTH_KINDS.sessionFamily, AUTH_KINDS.session]);
  });
  it("rechecks a tombstone changed after an unlocked discovery read, instead of restoring that family", async () => {
    const first = await enroll();
    const family = records(AUTH_KINDS.sessionFamily)[0];
    fake.recordReadHook = (kind, _id, locked) => {
      if (kind === AUTH_KINDS.session && !locked) {
        fake.recordReadHook = undefined;
        // Simulate another committed writer after the discovery snapshot was taken.
        family.payload.revokedAt = Date.now();
        fake.concurrentCommits.set(family.id, structuredClone(family));
      }
    };
    expect((await renew(first)).status).toBe(401);
    expect(records(AUTH_KINDS.session)).toHaveLength(1);
    expect(records(AUTH_KINDS.sessionFamily)[0].payload.revokedAt).toEqual(
      expect.any(Number)
    );
  });
  it.each(["user", "last-session"])(
    "rechecks family revocation racing the %s lookup read",
    async point => {
      const first = await enroll();
      const family = records(AUTH_KINDS.sessionFamily)[0];
      if (point === "user")
        fake.userReadHook = () => {
          family.payload.revokedAt = Date.now();
        };
      else {
        let reads = 0;
        fake.recordReadHook = kind => {
          if (kind === AUTH_KINDS.session && ++reads === 2)
            family.payload.revokedAt = Date.now();
        };
      }
      expect((await member(first.cookie)).status).toBe(401);
    }
  );
  it("refreshes an expired but unretired S with fresh proof only while its family is active", async () => {
    const first = await enroll({
      ...baseClaims(),
      exp: Math.floor(Date.now() / 1000) + 60,
    });
    const old = records(AUTH_KINDS.session)[0].payload;
    vi.spyOn(Date, "now").mockReturnValue(old.expiresAt + 1);
    expect((await member(first.cookie)).status).toBe(401);
    const refreshed = await renew(first);
    expect(refreshed.status).toBe(200);
    const cookie = cookiePair(refreshed.headers, SESSION_COOKIE);
    expect(records(AUTH_KINDS.sessionFamily)).toHaveLength(1);
    expect((await member(cookie)).status).toBe(200);
    expect((await logout(first.cookie, first.proof)).status).toBe(200);
    expect((await renew(first, cookie)).status).toBe(401);
  });
  it("uses a fully verified different UID as an atomic new-family method switch, without merging email identities", async () => {
    const first = await enroll();
    const originalUser = structuredClone([...fake.users.values()][0]);
    const oldFamily = records(AUTH_KINDS.sessionFamily)[0];
    const switched = await renew(first, first.cookie, {
      ...baseClaims(),
      sub: "different-verified-uid",
    });
    expect(switched.status).toBe(200);
    const next = cookiePair(switched.headers, SESSION_COOKIE);
    expect((await member(next)).data.id).not.toBe(originalUser.id);
    expect(fake.users.get(originalUser.id)).toEqual(originalUser);
    expect(fake.users.size).toBe(2);
    expect(fake.records.get(oldFamily.id).payload.revokedAt).toEqual(
      expect.any(Number)
    );
    expect(records(AUTH_KINDS.sessionFamily)).toHaveLength(2);
    expect((await member(first.cookie)).status).toBe(401);
    expect((await logout(first.cookie, first.proof)).status).toBe(200);
    expect((await member(next)).status).toBe(200);
  });
  it("rolls back an attempted UID switch if its new session fails, leaving the old family usable", async () => {
    const first = await enroll();
    fake.failKind = AUTH_KINDS.session;
    const failed = await renew(first, first.cookie, {
      ...baseClaims(),
      sub: "different-verified-uid",
    });
    expect(failed.status).toBe(503);
    expect(failed.headers.getSetCookie()).toHaveLength(0);
    expect(records(AUTH_KINDS.sessionFamily)).toHaveLength(1);
    expect(records(AUTH_KINDS.sessionFamily)[0].payload.revokedAt).toBeNull();
    expect(fake.users.size).toBe(1);
    expect((await member(first.cookie)).status).toBe(200);
  });
  it("fails closed for supplied malformed/missing old-token references, never treating them as a fresh login", async () => {
    const identity = await verifyFirebaseIdToken(await sign(), webConfig);
    for (const oldToken of ["", "bad", "A".repeat(44), randomToken()]) {
      await expect(
        firebaseAccount(identity, randomToken(), oldToken)
      ).rejects.toMatchObject({ status: 401 });
    }
    expect(fake.users.size).toBe(0);
    expect(fake.records.size).toBe(0);
  });
  it("rejects missing or malformed family/session references on lookup AND rotation", async () => {
    const first = await enroll();
    const identity = await verifyFirebaseIdToken(await sign(), webConfig);
    // Exercise storage directly for the corruption matrix, independently of
    // the intentional twelve-proof route throttle (covered separately).
    const rejectedRenewal = () =>
      expect(
        firebaseAccount(identity, randomToken(), nativeToken(first.cookie))
      ).rejects.toMatchObject({ status: 401 });
    const session = records(AUTH_KINDS.session)[0],
      family = records(AUTH_KINDS.sessionFamily)[0];
    const initialSession = structuredClone(session.payload),
      initialFamily = structuredClone(family.payload);
    for (const patch of [
      { familyId: undefined },
      { familyId: "bad" },
      { projectId: "other-project" },
      { userId: 999 },
      { subjectHash: "f".repeat(64) },
    ]) {
      fake.records.get(session.id).payload = { ...initialSession, ...patch };
      expect((await member(first.cookie)).status).toBe(401);
      await rejectedRenewal();
    }
    fake.records.get(session.id).payload = initialSession;
    for (const patch of [
      { id: "bad" },
      { userId: 999 },
      { projectId: "other-project" },
      { subjectHash: "f".repeat(64) },
      { provider: "google" },
      { revokedAt: "bad" },
      { createdAt: initialSession.createdAt + 1 },
    ]) {
      fake.records.get(family.id).payload = { ...initialFamily, ...patch };
      expect((await member(first.cookie)).status).toBe(401);
      await rejectedRenewal();
    }
    fake.records.delete(family.id);
    expect((await member(first.cookie)).status).toBe(401);
    await rejectedRenewal();
    expect(records(AUTH_KINDS.session)).toHaveLength(1);
  });
  it("fails closed on family read/write errors and never claims successful durable logout", async () => {
    const first = await enroll();
    fake.failReadKind = AUTH_KINDS.sessionFamily;
    await expect(lookupSession(nativeToken(first.cookie))).rejects.toThrow();
    expect((await member(first.cookie)).status).toBe(401);
    const rejected = await renew(first);
    expect(rejected.status).toBe(503);
    expect(rejected.headers.getSetCookie()).toHaveLength(0);
    expect(JSON.stringify(rejected.data)).not.toContain("PRIVATE");
    fake.failReadKind = undefined;
    fake.failKind = AUTH_KINDS.sessionFamily;
    const failedLogout = await logout(first.cookie, first.proof);
    expect(failedLogout.status).toBe(503);
    expect(records(AUTH_KINDS.sessionFamily)[0].payload.revokedAt).toBeNull();
    expect(records(AUTH_KINDS.session)[0].payload.revokedAt).toBeNull();
    expect((await member(first.cookie)).status).toBe(200);
    await expect(
      revokeStoredSession(nativeToken(first.cookie))
    ).rejects.toThrow();
    expect((await enroll()).result.status).toBe(503);
    expect(records(AUTH_KINDS.sessionFamily)).toHaveLength(1);
  });
  it("retries locked family operations only for bounded transaction failures", async () => {
    const first = await enroll();
    const identity = await verifyFirebaseIdToken(await sign(), webConfig),
      next = randomToken();
    fake.transientFailures = ["ER_LOCK_DEADLOCK", "ER_LOCK_WAIT_TIMEOUT"];
    await expect(
      firebaseAccount(identity, next, nativeToken(first.cookie))
    ).resolves.toEqual(expect.any(Number));
    fake.transientFailures = ["ER_LOCK_DEADLOCK"];
    await expect(
      revokeStoredSession(nativeToken(first.cookie))
    ).resolves.toBeUndefined();
    await expect(lookupSession(next)).resolves.toBeUndefined();
    fake.transientFailures = [
      "ER_LOCK_DEADLOCK",
      "ER_LOCK_WAIT_TIMEOUT",
      "ER_LOCK_DEADLOCK",
    ];
    await expect(
      revokeStoredSession(nativeToken(first.cookie))
    ).rejects.toMatchObject({ code: "ER_LOCK_DEADLOCK" });
  });
});

describe("verified Firebase login clears only the stale browser Manus identity", () => {
  it("expires the legacy cookie with exact secure options, preserving the existing legacy DB member", async () => {
    const legacy = {
      id: 55,
      openId: "existing-manus-member",
      email: "member@outlook.com",
      role: "admin",
      loginMethod: "google",
    };
    fake.users.set(55, structuredClone(legacy));
    const proof = await csrf();
    const result = await exchange({ idToken: await sign() }, proof, {
      Cookie: `${proof.cookie}; ${COOKIE_NAME}=stale-browser-manus-session`,
    });
    expect(result.status).toBe(200);
    const cleared = result.headers
      .getSetCookie()
      .find(cookie => cookie.startsWith(`${COOKIE_NAME}=`));
    expect(cleared).toBe(
      `${COOKIE_NAME}=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=None`
    );
    expect(fake.users.get(55)).toEqual(legacy);
    expect(
      (await member(cookiePair(result.headers, SESSION_COOKIE))).data.id
    ).not.toBe(55);
  });
  it("does not clear a legacy cookie when enrollment is unverified or persistence fails", async () => {
    const proof = await csrf();
    const headers = {
      Cookie: `${proof.cookie}; ${COOKIE_NAME}=stale-browser-manus-session`,
    };
    const unverified = await exchange(
      { idToken: await sign({ ...baseClaims(), email_verified: false }) },
      proof,
      headers
    );
    expect(unverified.status).toBe(403);
    expect(unverified.headers.getSetCookie()).toHaveLength(0);
    fake.failKind = AUTH_KINDS.session;
    const failed = await exchange({ idToken: await sign() }, proof, headers);
    expect(failed.status).toBe(503);
    expect(failed.headers.getSetCookie()).toHaveLength(0);
    expect(fake.users.size).toBe(0);
  });
  it("does not silently create a fresh family for a present malformed native cookie", async () => {
    const proof = await csrf();
    for (const cookie of [`${SESSION_COOKIE}=`, `${SESSION_COOKIE}=bad`]) {
      expect(
        (
          await exchange({ idToken: await sign() }, proof, {
            Cookie: `${proof.cookie}; ${cookie}`,
          })
        ).status
      ).toBe(401);
    }
    expect(records(AUTH_KINDS.sessionFamily)).toHaveLength(0);
    expect(fake.users.size).toBe(0);
  });
});

describe("bounded fixed provider networking and Secure Token key cache", () => {
  it.each([
    "redirect",
    "oversize",
    "declaredOversize",
    "malformed",
    "throw",
  ] as const)(
    "sanitizes accounts lookup %s failure and does not write app data",
    async mode => {
      lookupMode = mode;
      const logger = vi.spyOn(console, "error").mockImplementation(() => {});
      const result = (await enroll()).result;
      expect(result.status).toBe(503);
      expect(JSON.stringify(result.data)).not.toMatch(/PRIVATE|PASSWORD|TOKEN/);
      expect(logger).not.toHaveBeenCalled();
      expect(fake.writes).toHaveLength(0);
    }
  );
  it.each([
    "redirect",
    "oversize",
    "declaredOversize",
    "malformed",
    "throw",
  ] as const)("fails closed on X509 key endpoint %s failure", async mode => {
    certMode = mode;
    const result = (await enroll()).result;
    expect(result.status).toBe(503);
    expect(fake.writes).toHaveLength(0);
    expect(
      providerCalls.every(call => call.url === FIREBASE_CERTS_ENDPOINT)
    ).toBe(true);
  });
  it("rejects malformed, excessive, non-X509 certificates and unknown key IDs without arbitrary fetching", async () => {
    for (const value of [
      {},
      [],
      { "firebase-test-key": "not a certificate" },
      { "https://evil.invalid": certificate },
      Object.fromEntries(
        Array.from({ length: 17 }, (_, i) => [`kid-${i}`, certificate])
      ),
    ]) {
      certificateOverride = value;
      expect((await enroll()).result.status).toBe(401);
    }
    expect(
      providerCalls.every(call => call.url === FIREBASE_CERTS_ENDPOINT)
    ).toBe(true);
    expect(fake.writes).toHaveLength(0);
  });
  it("races a hung transport ignoring AbortSignal against the 5-second deadline", async () => {
    lookupMode = "hang";
    const start = performance.now();
    const result = (await enroll()).result;
    expect(result.status).toBe(503);
    expect(performance.now() - start).toBeLessThan(6500);
    expect(performance.now() - start).toBeGreaterThan(4500);
    expect(providerCalls.at(-1)!.signal!.aborted).toBe(true);
    expect(fake.writes).toHaveLength(0);
    expect(FIREBASE_REMOTE_LIMITS).toEqual({
      deadlineMs: 5000,
      maxBytes: 65536,
    });
  }, 10000);
  it("also bounds stalled response-body reads to the same deadline", async () => {
    lookupMode = "streamHang";
    const start = performance.now();
    const result = (await enroll()).result;
    expect(result.status).toBe(503);
    expect(performance.now() - start).toBeLessThan(6500);
    expect(fake.writes).toHaveLength(0);
  }, 10000);
  it("caches fixed X509 keys, cools down unknown kids, and refreshes at bounded max-age expiry", async () => {
    cacheControl = "max-age=60";
    await verifyFirebaseIdToken(await sign(), webConfig);
    await verifyFirebaseIdToken(await sign(), webConfig);
    expect(
      providerCalls.filter(call => call.url === FIREBASE_CERTS_ENDPOINT)
    ).toHaveLength(1);
    await expect(
      verifyFirebaseIdToken(
        await sign(baseClaims(), signing, { kid: "unknown" }),
        webConfig
      )
    ).rejects.toBeDefined();
    expect(
      providerCalls.filter(call => call.url === FIREBASE_CERTS_ENDPOINT)
    ).toHaveLength(1);
    const future = Date.now() + 61_000;
    vi.spyOn(Date, "now").mockReturnValue(future);
    cacheControl = "max-age=0";
    await verifyFirebaseIdToken(await sign(), webConfig);
    expect(
      providerCalls.filter(call => call.url === FIREBASE_CERTS_ENDPOINT)
    ).toHaveLength(2);
  });
});
