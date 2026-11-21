import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import express from "express";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  COOKIE_NAME,
  OAUTH_STATE_COOKIE,
  encodeOAuthState,
} from "../shared/const";

const fake = vi.hoisted(() => ({
  exchange: vi.fn(),
  identity: vi.fn(),
  mint: vi.fn(),
  upsert: vi.fn(),
  revoke: vi.fn(),
}));
vi.mock("./_core/sdk", () => ({
  sdk: {
    exchangeCodeForToken: fake.exchange,
    getUserInfo: fake.identity,
    createSessionToken: fake.mint,
  },
}));
vi.mock("./db", () => ({ upsertUser: fake.upsert }));
vi.mock("./features/member-auth-storage", () => ({
  chargeAttempts: vi.fn(),
  firebaseAccount: vi.fn(),
  firebaseSubjectHash: vi.fn(),
  lookupSession: vi.fn(),
  revokeStoredSession: fake.revoke,
}));
import { registerOAuthRoutes } from "./_core/oauth";
import { registerMemberAuthRoutes } from "./features/member-auth";

let server: Server;
let origin: string;
const native = "A".repeat(43);
const csrf = "B".repeat(42) + "A";
const nonce = "test-browser-nonce";
const state = encodeOAuthState({
  redirectUri: "https://respawn.example/api/oauth/callback",
  nonce,
});
async function callback(cookie: string, value = state) {
  return fetch(
    `${origin}/api/oauth/callback?${new URLSearchParams({ code: "provider-code", state: value })}`,
    {
      headers: { Cookie: cookie },
      redirect: "manual",
    }
  );
}
function cookies(response: Response): string[] {
  return response.headers.getSetCookie();
}
beforeAll(async () => {
  const app = express();
  registerMemberAuthRoutes(app);
  registerOAuthRoutes(app);
  server = await new Promise<Server>(resolve => {
    const listener = app.listen(0, "127.0.0.1", () => resolve(listener));
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  await new Promise<void>(resolve => server.close(() => resolve()));
});
beforeEach(() => {
  vi.clearAllMocks();
  fake.exchange.mockResolvedValue({ accessToken: "test-provider-proof" });
  fake.identity.mockResolvedValue({
    openId: "existing-manus-member",
    name: "Existing Member",
    email: "existing@example.com",
    loginMethod: "manus",
  });
  fake.mint.mockResolvedValue("new-legacy-session");
  fake.upsert.mockResolvedValue(undefined);
  fake.revoke.mockResolvedValue(undefined);
});

describe("verified legacy OAuth/native session method switch", () => {
  it("awaits native revocation after valid OAuth state and identity without requiring a logout CSRF header", async () => {
    let release!: () => void;
    fake.revoke.mockImplementationOnce(
      () =>
        new Promise<void>(resolve => {
          release = resolve;
        })
    );
    const request = callback(
      `${OAUTH_STATE_COOKIE}=${nonce}; __Host-respawn_session=${native}`
    );
    await vi.waitFor(() => expect(fake.revoke).toHaveBeenCalledWith(native));
    release();
    const response = await request;
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("/");
    expect(
      cookies(response).some(value =>
        value.startsWith("__Host-respawn_session=;")
      )
    ).toBe(true);
    expect(
      cookies(response).some(value =>
        value.startsWith(`${COOKIE_NAME}=new-legacy-session;`)
      )
    ).toBe(true);
    expect(fake.identity).toHaveBeenCalledWith("test-provider-proof");
  });
  it("rejects mismatched browser state before any provider exchange or native cleanup", async () => {
    const response = await callback(
      `${OAUTH_STATE_COOKIE}=wrong; __Host-respawn_session=${native}`
    );
    expect(response.status).toBe(403);
    expect(fake.exchange).not.toHaveBeenCalled();
    expect(fake.revoke).not.toHaveBeenCalled();
    expect(cookies(response)).toHaveLength(0);
  });
  it("preserves native sessions when provider authorization fails", async () => {
    fake.exchange.mockRejectedValueOnce(
      new Error("test authorization failure")
    );
    const response = await callback(
      `${OAUTH_STATE_COOKIE}=${nonce}; __Host-respawn_session=${native}`
    );
    expect(response.status).toBe(500);
    expect(fake.revoke).not.toHaveBeenCalled();
    expect(
      cookies(response).some(value =>
        value.startsWith("__Host-respawn_session=")
      )
    ).toBe(false);
  });
  it("does not replace native identity when a verified provider response lacks identity", async () => {
    fake.identity.mockResolvedValueOnce({ name: "Missing identity" });
    const response = await callback(
      `${OAUTH_STATE_COOKIE}=${nonce}; __Host-respawn_session=${native}`
    );
    expect(response.status).toBe(400);
    expect(fake.upsert).not.toHaveBeenCalled();
    expect(fake.revoke).not.toHaveBeenCalled();
    expect(fake.mint).not.toHaveBeenCalled();
  });
  it("does not mint a legacy cookie or claim success if native durable revocation fails", async () => {
    fake.revoke.mockRejectedValueOnce(
      new Error("test persistence unavailable")
    );
    const response = await callback(
      `${OAUTH_STATE_COOKIE}=${nonce}; __Host-respawn_session=${native}`
    );
    expect(response.status).toBe(500);
    expect(
      cookies(response).some(value => value.startsWith(`${COOKIE_NAME}=`))
    ).toBe(false);
    expect(
      cookies(response).some(value =>
        value.startsWith("__Host-respawn_session=;")
      )
    ).toBe(true);
    expect(await response.json()).toEqual({ error: "OAuth callback failed" });
  });
  it("normal logout still rejects native requests without a browser-bound CSRF header", async () => {
    const response = await fetch(`${origin}/api/auth/logout`, {
      method: "POST",
      headers: { Cookie: `__Host-respawn_session=${native}` },
    });
    expect(response.status).toBe(403);
    expect(fake.revoke).not.toHaveBeenCalled();
  });
  it("normal logout with matched CSRF still durably revokes native sessions", async () => {
    const response = await fetch(`${origin}/api/auth/logout`, {
      method: "POST",
      headers: {
        Cookie: `__Host-respawn_session=${native}; __Host-respawn_csrf=${csrf}`,
        "X-Respawn-CSRF": csrf,
      },
    });
    expect(response.status).toBe(200);
    expect(fake.revoke).toHaveBeenCalledWith(native);
    expect(await response.json()).toEqual({ ok: true });
  });
});
