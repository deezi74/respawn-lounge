import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { User } from "firebase/auth";
import type { MemberAuthOptions } from "../shared/member-auth-types";

const sdk = vi.hoisted(() => ({
  auth: { currentUser: null as User | null },
  apps: [] as { name: string }[],
  initializeApp: vi.fn(),
  getAuth: vi.fn(),
  getIdToken: vi.fn(),
  getIdTokenResult: vi.fn(),
  createUserWithEmailAndPassword: vi.fn(),
  signInWithEmailAndPassword: vi.fn(),
  updateProfile: vi.fn(),
  sendEmailVerification: vi.fn(),
  reload: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  signInWithPopup: vi.fn(),
  signOut: vi.fn(),
  onIdTokenChanged: vi.fn(),
  unsubscribe: vi.fn(),
  listener: null as null | ((user: User | null) => void),
}));
vi.mock("firebase/app", () => ({
  initializeApp: sdk.initializeApp,
  getApps: () => sdk.apps,
}));
vi.mock("firebase/auth", () => ({
  getAuth: sdk.getAuth,
  getIdToken: sdk.getIdToken,
  getIdTokenResult: sdk.getIdTokenResult,
  createUserWithEmailAndPassword: sdk.createUserWithEmailAndPassword,
  signInWithEmailAndPassword: sdk.signInWithEmailAndPassword,
  updateProfile: sdk.updateProfile,
  sendEmailVerification: sdk.sendEmailVerification,
  reload: sdk.reload,
  sendPasswordResetEmail: sdk.sendPasswordResetEmail,
  signInWithPopup: sdk.signInWithPopup,
  signOut: sdk.signOut,
  onIdTokenChanged: sdk.onIdTokenChanged,
  GoogleAuthProvider: class GoogleAuthProvider {
    providerId = "google.com";
  },
}));
const options: MemberAuthOptions = {
  provider: "firebase",
  firebase: {
    apiKey: "mock-public-key",
    authDomain: "mock-project.firebaseapp.com",
    projectId: "mock-project",
    appId: "mock-app",
  },
  emailAvailable: true,
  googleAvailable: true,
  manusAvailable: true,
  emailVerificationAvailable: true,
  passwordResetAvailable: true,
};
const draft = {
  name: "  Gamer  ",
  email: "  GAMER@Outlook.COM ",
  password: "a unique respawn password",
  confirmPassword: "a unique respawn password",
};
const response = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}
const tick = async () => {
  for (let i = 0; i < 100; i++) await Promise.resolve();
};
let bridge: typeof import("../client/src/components/auth/firebase-session");
let client: typeof import("../client/src/components/auth/firebase-auth-client");
type MutableUser = { -readonly [Key in keyof User]: User[Key] };
let user: MutableUser;
let fetchMock: ReturnType<typeof vi.fn>;
let cleanup: (() => void) | undefined;
let identity: ReturnType<typeof vi.fn>;
let exchanged: ReturnType<typeof vi.fn>;
let extraCleanups: (() => void)[] = [];
beforeEach(async () => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.useFakeTimers();
  extraCleanups = [];
  sdk.auth.currentUser = null;
  sdk.apps = [];
  sdk.listener = null;
  user = {
    uid: "mock-uid",
    email: "gamer@outlook.com",
    emailVerified: false,
  } as MutableUser;
  sdk.initializeApp.mockImplementation((_config, name) => {
    const app = { name };
    sdk.apps.push(app);
    return app;
  });
  sdk.getAuth.mockReturnValue(sdk.auth);
  sdk.getIdToken.mockResolvedValue("mock-provider-proof");
  sdk.getIdTokenResult.mockImplementation(async () => ({
    expirationTime: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  }));
  sdk.createUserWithEmailAndPassword.mockImplementation(async () => {
    sdk.auth.currentUser = user;
    sdk.listener?.(user);
    return { user };
  });
  sdk.signInWithEmailAndPassword.mockImplementation(async () => {
    sdk.auth.currentUser = user;
    sdk.listener?.(user);
    return { user };
  });
  sdk.signInWithPopup.mockImplementation(async () => {
    sdk.auth.currentUser = user;
    sdk.listener?.(user);
    return { user };
  });
  sdk.updateProfile.mockResolvedValue(undefined);
  sdk.sendEmailVerification.mockResolvedValue(undefined);
  sdk.reload.mockResolvedValue(undefined);
  sdk.sendPasswordResetEmail.mockResolvedValue(undefined);
  sdk.signOut.mockImplementation(async () => {
    sdk.auth.currentUser = null;
    sdk.listener?.(null);
  });
  sdk.onIdTokenChanged.mockImplementation((_auth, callback) => {
    sdk.listener = callback;
    return sdk.unsubscribe;
  });
  fetchMock = vi
    .fn()
    .mockImplementation(async (path: string) =>
      path === "/api/auth/csrf"
        ? response({ csrfToken: "browser-csrf" })
        : path === "/api/auth/logout"
          ? response({ ok: true })
          : response({ ok: true, expiresAt: Date.now() + 55 * 60 * 1000 })
    );
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("localStorage", { setItem: vi.fn() });
  vi.stubGlobal("sessionStorage", { setItem: vi.fn() });
  bridge = await import("../client/src/components/auth/firebase-session");
  client = await import("../client/src/components/auth/firebase-auth-client");
  identity = vi.fn().mockResolvedValue(null);
  exchanged = vi.fn().mockResolvedValue(undefined);
  cleanup = bridge.connectFirebaseBridge(options, {
    currentIdentity: identity,
    exchanged,
  });
});
afterEach(() => {
  cleanup?.();
  extraCleanups.forEach(disconnect => disconnect());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function mockTabCoordination({
  storageDenied = false,
  channelUnavailable = false,
} = {}) {
  const values = new Map<string, string>();
  const storageListeners = new Set<(event: StorageEvent) => void>();
  const messages: (() => void)[] = [];
  const channels = new Set<MockChannel>();
  class MockChannel {
    onmessage: ((event: { data: unknown }) => void) | null = null;
    constructor(readonly name: string) {
      channels.add(this);
    }
    postMessage = vi.fn((data: unknown) => {
      for (const peer of channels) {
        if (peer !== this && peer.name === this.name)
          messages.push(() => {
            if (channels.has(peer)) peer.onmessage?.({ data });
          });
      }
    });
    close = vi.fn(() => channels.delete(this));
  }
  const storage = {
    getItem: vi.fn((key: string) => {
      if (storageDenied) throw new Error("Storage denied");
      return values.get(key) ?? null;
    }),
    setItem: vi.fn((key: string, value: string) => {
      if (storageDenied) throw new Error("Storage denied");
      values.set(key, value);
    }),
  };
  let queue: Promise<unknown> = Promise.resolve();
  let active = 0,
    maximumActive = 0;
  const locks = {
    request: vi.fn((name: string, operation: () => Promise<unknown>) => {
      const result = queue.then(async () => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        try {
          return await operation();
        } finally {
          active -= 1;
        }
      });
      queue = result.catch(() => undefined);
      return result;
    }),
  };
  vi.stubGlobal("window", {
    addEventListener: vi.fn(
      (type: string, listener: (event: StorageEvent) => void) => {
        if (type === "storage") storageListeners.add(listener);
      }
    ),
    removeEventListener: vi.fn(
      (type: string, listener: (event: StorageEvent) => void) => {
        if (type === "storage") storageListeners.delete(listener);
      }
    ),
  });
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("navigator", { locks });
  vi.stubGlobal(
    "BroadcastChannel",
    channelUnavailable ? undefined : MockChannel
  );
  bridge.prepareFirebase(options);
  return {
    storage,
    locks,
    channels,
    storageListeners,
    maximumActive: () => maximumActive,
    deliverMessages: () => {
      messages.splice(0).forEach(deliver => deliver());
    },
    deliverStorage: () => {
      for (const [key, newValue] of values)
        storageListeners.forEach(listener =>
          listener({ key, newValue } as StorageEvent)
        );
    },
  };
}
async function secondTab() {
  const firstListener = sdk.listener;
  const provider = { currentUser: null as User | null };
  const callbacks = new Map<object, ((user: User | null) => void) | null>([
    [sdk.auth, firstListener],
  ]);
  sdk.getAuth.mockReturnValue(provider);
  sdk.onIdTokenChanged.mockImplementation((auth, callback) => {
    callbacks.set(auth, callback);
    return vi.fn();
  });
  sdk.signOut.mockImplementation(async auth => {
    auth.currentUser = null;
    callbacks.get(auth)?.(null);
  });
  vi.resetModules();
  const runtime = await import(
    "../client/src/components/auth/firebase-session"
  );
  const refresh = vi.fn().mockResolvedValue(undefined);
  extraCleanups.push(
    runtime.connectFirebaseBridge(options, {
      currentIdentity: vi.fn().mockResolvedValue(null),
      exchanged: refresh,
    })
  );
  return { runtime, provider, firstListener, refresh };
}

describe("official Firebase provider operations", () => {
  it("initializes only Auth with the whitelisted public config before Google click", () => {
    expect(sdk.initializeApp).toHaveBeenCalledWith(
      options.firebase,
      "respawn-auth-mock-project"
    );
    expect(sdk.getAuth).toHaveBeenCalled();
    bridge.prepareFirebase(options);
    expect(sdk.initializeApp).toHaveBeenCalledTimes(1);
  });
  it("signup uses SDK credentials, sanitized profile and actual default verification email, never backend passwords", async () => {
    const result = await client.submitFirebaseEmail("signup", draft);
    expect(result).toEqual({ status: "verification", user, emailSent: true });
    expect(sdk.createUserWithEmailAndPassword).toHaveBeenCalledWith(
      sdk.auth,
      "gamer@outlook.com",
      draft.password
    );
    expect(sdk.updateProfile).toHaveBeenCalledWith(user, {
      displayName: "Gamer",
    });
    expect(sdk.sendEmailVerification).toHaveBeenCalledWith(user);
    expect(sdk.updateProfile.mock.invocationCallOrder[0]).toBeLessThan(
      sdk.sendEmailVerification.mock.invocationCallOrder[0]
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(exchanged).not.toHaveBeenCalled();
  });
  it("preserves the real unverified signup after delivery failure without fake send or app exchange", async () => {
    const error = { code: "auth/too-many-requests" };
    sdk.sendEmailVerification.mockRejectedValue(error);
    expect(await client.submitFirebaseEmail("signup", draft)).toEqual({
      status: "verification",
      user,
      deliveryError: error,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("unverified login shares verification screen with no exchange and no automatic resend", async () => {
    expect(await client.submitFirebaseEmail("login", draft)).toEqual({
      status: "verification",
      user,
    });
    expect(sdk.signInWithEmailAndPassword).toHaveBeenCalledWith(
      sdk.auth,
      "gamer@outlook.com",
      draft.password
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sdk.sendEmailVerification).not.toHaveBeenCalled();
  });
  it("blocks invalid forms before provider/network calls", async () => {
    await expect(
      client.submitFirebaseEmail("signup", {
        ...draft,
        confirmPassword: "wrong",
      })
    ).rejects.toThrow(/Check/);
    expect(sdk.createUserWithEmailAndPassword).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("Google popup starts synchronously in user call, uses SDK identity and no invented redirect", async () => {
    user.emailVerified = true;
    const pending = client.submitFirebaseGoogle();
    expect(sdk.signInWithPopup).toHaveBeenCalledTimes(1);
    expect(sdk.signInWithPopup.mock.calls[0][1].providerId).toBe("google.com");
    expect(await pending).toEqual({ status: "verified" });
    expect(exchanged).toHaveBeenCalledTimes(1);
  });
  it("an initial signed-out provider snapshot does not cancel an already activated popup", async () => {
    user.emailVerified = true;
    const credential = deferred<{ user: User }>();
    sdk.signInWithPopup.mockImplementation(async () => {
      const result = await credential.promise;
      sdk.auth.currentUser = user;
      sdk.listener?.(user);
      return result;
    });
    const login = client.submitFirebaseGoogle();
    expect(sdk.signInWithPopup).toHaveBeenCalledTimes(1);
    sdk.listener?.(null);
    credential.resolve({ user });
    await expect(login).resolves.toEqual({ status: "verified" });
  });
  it.each([
    "auth/popup-blocked",
    "auth/popup-closed-by-user",
    "auth/operation-not-supported-in-this-environment",
  ])("surfaces truthful popup error %s without fake exchange", async code => {
    sdk.signInWithPopup.mockRejectedValue({ code });
    await expect(client.submitFirebaseGoogle()).rejects.toEqual({ code });
    expect(bridge.firebaseErrorMessage({ code })).toMatch(/browser|cancelled/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("check reloads and refreshes proof, and still refuses unverified enrollment", async () => {
    sdk.auth.currentUser = user;
    expect(await client.checkFirebaseVerification(user)).toEqual({
      status: "verification",
      user,
    });
    expect(sdk.reload).toHaveBeenCalledWith(user);
    expect(sdk.getIdToken).toHaveBeenCalledWith(user, true);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("check exchanges only after provider reload confirms verification and fresh token", async () => {
    sdk.auth.currentUser = user;
    sdk.reload.mockImplementation(async () => {
      user.emailVerified = true;
    });
    expect(await client.checkFirebaseVerification(user)).toEqual({
      status: "verified",
    });
    expect(sdk.reload.mock.invocationCallOrder[0]).toBeLessThan(
      sdk.getIdToken.mock.invocationCallOrder[0]
    );
    expect(sdk.getIdToken.mock.invocationCallOrder[0]).toBeLessThan(
      fetchMock.mock.invocationCallOrder[0]
    );
  });
  it("resend calls the actual provider with no custom URL and propagates rate limits", async () => {
    sdk.auth.currentUser = user;
    await client.resendFirebaseVerification(user);
    expect(sdk.sendEmailVerification).toHaveBeenCalledWith(user);
    sdk.sendEmailVerification.mockRejectedValue({
      code: "auth/too-many-requests",
    });
    await expect(client.resendFirebaseVerification(user)).rejects.toEqual({
      code: "auth/too-many-requests",
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("password reset is real, any-email and generic only after accepted provider operation", async () => {
    expect(await client.resetFirebasePassword("  Player@Yahoo.COM ")).toBe(
      client.PASSWORD_RESET_ACCEPTED
    );
    expect(sdk.sendPasswordResetEmail).toHaveBeenCalledWith(
      sdk.auth,
      "player@yahoo.com"
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it.each([
    "auth/too-many-requests",
    "auth/operation-not-allowed",
    "auth/network-request-failed",
  ])("does not falsely claim reset delivery for %s", async code => {
    sdk.sendPasswordResetEmail.mockRejectedValue({ code });
    await expect(
      client.resetFirebasePassword("player@gmail.com")
    ).rejects.toEqual({ code });
    expect(bridge.firebaseErrorMessage({ code })).toMatch(
      /wait|setup|connection/
    );
  });
});

describe("CSRF proof exchanges and native-cookie constraints", () => {
  it("verified email sends only ID proof with CSRF, HttpOnly cookie remains server-owned", async () => {
    user.emailVerified = true;
    await client.submitFirebaseEmail("login", draft);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/auth/csrf");
    const [path, init] = fetchMock.mock.calls[1];
    expect(path).toBe("/api/auth/firebase/session");
    expect(init).toMatchObject({
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        "X-Respawn-CSRF": "browser-csrf",
      },
    });
    expect(JSON.parse(init.body)).toEqual({ idToken: "mock-provider-proof" });
    expect(init.body).not.toContain(draft.password);
    expect(init.headers).not.toHaveProperty("Authorization");
    expect(localStorage.setItem).not.toHaveBeenCalled();
    expect(sessionStorage.setItem).not.toHaveBeenCalled();
  });
  it("deduplicates simultaneous identical proof and serializes cookie writes", async () => {
    user.emailVerified = true;
    sdk.auth.currentUser = user;
    await bridge.runFirebaseAction(async intent => {
      const values = await Promise.all([
        bridge.exchangeFirebaseSession(user, intent),
        bridge.exchangeFirebaseSession(user, intent),
      ]);
      expect(values[0]).toBe(values[1]);
    });
    expect(
      fetchMock.mock.calls.filter(
        ([path]) => path === "/api/auth/firebase/session"
      )
    ).toHaveLength(1);
    expect(exchanged).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])(
    "rejects unconfirmed or over-one-hour cookie expiry (overbound=%s)",
    async overbound => {
      user.emailVerified = true;
      fetchMock.mockImplementation(async path =>
        path === "/api/auth/csrf"
          ? response({ csrfToken: "csrf" })
          : response(
              overbound
                ? { ok: true, expiresAt: Date.now() + 2 * 60 * 60 * 1000 }
                : { ok: true }
            )
      );
      await expect(client.submitFirebaseEmail("login", draft)).rejects.toThrow(
        /not confirmed/
      );
      expect(exchanged).not.toHaveBeenCalled();
    }
  );
  it("missing CSRF prevents session POST and provider proof errors do not fabricate login", async () => {
    user.emailVerified = true;
    fetchMock.mockResolvedValue(response({ csrfToken: "" }));
    await expect(client.submitFirebaseEmail("login", draft)).rejects.toThrow(
      /secure form session/
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
  it("ignores stale user proof after account changes", async () => {
    user.emailVerified = true;
    sdk.auth.currentUser = user;
    const token = deferred<string>();
    sdk.getIdToken.mockReturnValue(token.promise);
    const pending = bridge.runFirebaseAction(intent =>
      bridge.exchangeFirebaseSession(user, intent)
    );
    const rejection = expect(pending).rejects.toMatchObject({
      name: "AbortError",
    });
    sdk.auth.currentUser = { ...user, uid: "different-user" } as User;
    token.resolve("late-proof");
    await rejection;
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("bridge restore, refresh, legacy identity and logout lifecycle", () => {
  it("restores verified SDK proof on page load, never an unverified account", async () => {
    sdk.auth.currentUser = user;
    sdk.listener?.(user);
    await tick();
    expect(fetchMock).not.toHaveBeenCalled();
    user.emailVerified = true;
    sdk.listener?.(user);
    await tick();
    expect(identity).toHaveBeenCalled();
    expect(exchanged).toHaveBeenCalledTimes(1);
    expect(bridge.getFirebaseSessionState().restoring).toBe(false);
  });
  it("never silently overwrites an existing Manus member from stale Firebase persistence", async () => {
    user.emailVerified = true;
    sdk.auth.currentUser = user;
    identity.mockResolvedValue({ loginMethod: "manus" });
    sdk.listener?.(user);
    await tick();
    expect(identity).toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
    sdk.listener?.(user);
    await tick();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(sdk.signOut).not.toHaveBeenCalled();
  });
  it("reports failed restore, does not invent an authenticated app user", async () => {
    user.emailVerified = true;
    sdk.auth.currentUser = user;
    fetchMock.mockRejectedValue(new Error("Offline"));
    await bridge.restoreFirebaseSession();
    expect(bridge.getFirebaseSessionState()).toMatchObject({
      restoring: false,
      error: expect.stringMatching(/could not be restored.*Offline/),
    });
    expect(exchanged).not.toHaveBeenCalled();
  });
  it("renews ahead of capped proof/cookie expiry with fresh provider proof", async () => {
    user.emailVerified = true;
    sdk.auth.currentUser = user;
    identity.mockResolvedValue({ loginMethod: "respawn-firebase" });
    await bridge.restoreFirebaseSession();
    sdk.getIdToken.mockResolvedValue("renewed-provider-proof");
    await vi.advanceTimersByTimeAsync(50 * 60 * 1000);
    expect(sdk.getIdToken).toHaveBeenLastCalledWith(user, true);
    expect(
      fetchMock.mock.calls.filter(
        ([path]) => path === "/api/auth/firebase/session"
      )
    ).toHaveLength(2);
  });
  it("provider null cancels renewal and pending proof and prevents automatic reenrollment", async () => {
    user.emailVerified = true;
    sdk.auth.currentUser = user;
    await bridge.restoreFirebaseSession();
    expect(vi.getTimerCount()).toBe(1);
    const proof = deferred<string>();
    sdk.getIdToken.mockReturnValue(proof.promise);
    const login = client.submitFirebaseGoogle();
    const rejected = expect(login).rejects.toMatchObject({
      name: "AbortError",
    });
    await tick();
    sdk.auth.currentUser = null;
    sdk.listener?.(null);
    expect(vi.getTimerCount()).toBe(0);
    expect(bridge.getFirebaseSessionState().restoring).toBe(false);
    // Even the same provider object returning must not make the stale intent valid.
    sdk.auth.currentUser = user;
    sdk.listener?.(user);
    proof.resolve("late-proof");
    await rejected;
    const count = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    await bridge.restoreFirebaseSession();
    expect(fetchMock).toHaveBeenCalledTimes(count);
    sdk.getIdToken.mockResolvedValue("explicit-proof");
    await expect(client.submitFirebaseGoogle()).resolves.toEqual({
      status: "verified",
    });
  });
  it("owned provider-null callbacks do not cancel a Manus switch or deadlock logout", async () => {
    sdk.auth.currentUser = user;
    await expect(bridge.prepareManusLogin()).resolves.toBeUndefined();
    expect(sdk.auth.currentUser).toBeNull();
    sdk.auth.currentUser = user;
    await expect(
      bridge.logoutMemberSessions(vi.fn().mockResolvedValue(undefined))
    ).resolves.toBeUndefined();
    expect(sdk.signOut).toHaveBeenCalledTimes(2);
  });
  it("explicit logout signs out provider, revokes native with CSRF, awaits legacy and blocks reenrollment", async () => {
    user.emailVerified = true;
    sdk.auth.currentUser = user;
    const legacy = vi.fn().mockResolvedValue(undefined);
    await bridge.logoutMemberSessions(legacy);
    expect(sdk.signOut).toHaveBeenCalledWith(sdk.auth);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/auth/csrf");
    expect(fetchMock.mock.calls[1]).toEqual([
      "/api/auth/logout",
      expect.objectContaining({
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Respawn-CSRF": "browser-csrf",
        },
      }),
    ]);
    expect(sdk.signOut.mock.invocationCallOrder[0]).toBeLessThan(
      fetchMock.mock.invocationCallOrder[0]
    );
    expect(fetchMock.mock.invocationCallOrder[1]).toBeLessThan(
      legacy.mock.invocationCallOrder[0]
    );
    sdk.auth.currentUser = user;
    sdk.listener?.(user);
    await tick();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
  it("logout waits for a dispatched exchange to drain so late Set-Cookie cannot race revocation", async () => {
    user.emailVerified = true;
    const session = deferred<Response>();
    fetchMock.mockImplementation(async path =>
      path === "/api/auth/csrf"
        ? response({ csrfToken: "csrf" })
        : path === "/api/auth/firebase/session"
          ? session.promise
          : response({ ok: true })
    );
    const login = client.submitFirebaseEmail("login", draft);
    const rejection = expect(login).rejects.toMatchObject({
      name: "AbortError",
    });
    await tick();
    expect(fetchMock.mock.calls[1][0]).toBe("/api/auth/firebase/session");
    const legacy = vi.fn().mockResolvedValue(undefined),
      logout = bridge.logoutMemberSessions(legacy);
    await tick();
    expect(sdk.signOut).not.toHaveBeenCalled();
    session.resolve(
      response({ ok: true, expiresAt: Date.now() + 55 * 60 * 1000 })
    );
    await rejection;
    await logout;
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      "/api/auth/csrf",
      "/api/auth/firebase/session",
      "/api/auth/csrf",
      "/api/auth/logout",
    ]);
    expect(exchanged).not.toHaveBeenCalled();
    expect(legacy).toHaveBeenCalledTimes(1);
  });
  it("logout invalidates pending provider operations, drains them, and signs late provider out", async () => {
    const credential = deferred<{ user: User }>();
    sdk.signInWithEmailAndPassword.mockImplementation(async () => {
      const value = await credential.promise;
      sdk.auth.currentUser = user;
      return value;
    });
    const login = client.submitFirebaseEmail("login", draft),
      rejected = expect(login).rejects.toMatchObject({ name: "AbortError" });
    const logout = bridge.logoutMemberSessions(
      vi.fn().mockResolvedValue(undefined)
    );
    await tick();
    expect(sdk.signOut).not.toHaveBeenCalled();
    credential.resolve({ user });
    await rejected;
    await logout;
    expect(sdk.auth.currentUser).toBeNull();
    expect(
      fetchMock.mock.calls.some(
        ([path]) => path === "/api/auth/firebase/session"
      )
    ).toBe(false);
  });
  it.each(["native", "legacy", "provider"])(
    "does not falsely report successful logout when %s revocation fails",
    async kind => {
      const legacy = vi.fn().mockResolvedValue(undefined);
      if (kind === "native")
        fetchMock.mockImplementation(async path =>
          path === "/api/auth/csrf"
            ? response({ csrfToken: "csrf" })
            : response({ error: "Revocation failed" }, 503)
        );
      if (kind === "legacy")
        legacy.mockRejectedValue(new Error("Legacy revocation failed"));
      if (kind === "provider")
        sdk.signOut.mockRejectedValue(new Error("Provider sign-out failed"));
      await expect(bridge.logoutMemberSessions(legacy)).rejects.toThrow(
        /failed/
      );
      expect(bridge.getFirebaseSessionState()).toMatchObject({
        loggingOut: false,
        error: expect.stringMatching(/could not be completed/),
      });
      if (kind !== "legacy") expect(legacy).not.toHaveBeenCalled();
    }
  );
  it("manual Manus method drains and awaits Firebase signOut without clearing/revoking native identity", async () => {
    user.emailVerified = true;
    sdk.auth.currentUser = user;
    const signedOut = deferred<void>();
    sdk.signOut.mockReturnValue(signedOut.promise);
    let finished = false;
    const pending = bridge.prepareManusLogin().then(() => {
      finished = true;
    });
    await tick();
    expect(sdk.signOut).toHaveBeenCalled();
    expect(finished).toBe(false);
    signedOut.resolve();
    await pending;
    expect(finished).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
    sdk.listener?.(user);
    await tick();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("initializes persisted Firebase before logout even if initial app setup has not finished", async () => {
    cleanup?.();
    cleanup = undefined;
    vi.resetModules();
    bridge = await import("../client/src/components/auth/firebase-session");
    sdk.auth.currentUser = user;
    fetchMock.mockImplementation(async path =>
      path === "/api/auth/options"
        ? response(options)
        : path === "/api/auth/csrf"
          ? response({ csrfToken: "csrf" })
          : response({ ok: true })
    );
    await bridge.logoutMemberSessions(vi.fn().mockResolvedValue(undefined));
    expect(fetchMock.mock.calls[0][0]).toBe("/api/auth/options");
    expect(sdk.signOut).toHaveBeenCalledWith(sdk.auth);
    expect(sdk.auth.currentUser).toBeNull();
  });
  it("locks manual Firebase methods while legacy provider sign-out is still finishing", async () => {
    const signedOut = deferred<void>();
    sdk.signOut.mockReturnValue(signedOut.promise);
    const switching = bridge.prepareManusLogin();
    await tick();
    await expect(
      bridge.runFirebaseAction(async () => undefined)
    ).rejects.toThrow(/still finishing/);
    signedOut.resolve();
    await switching;
  });
  it("deduplicates simultaneous sign-outs and invalidates a pending legacy method on logout", async () => {
    const signedOut = deferred<void>();
    sdk.signOut.mockReturnValueOnce(signedOut.promise);
    const switching = bridge.prepareManusLogin();
    const rejected = expect(switching).rejects.toMatchObject({
      name: "AbortError",
    });
    await tick();
    const legacy = vi.fn().mockResolvedValue(undefined);
    const first = bridge.logoutMemberSessions(legacy),
      second = bridge.logoutMemberSessions(legacy);
    expect(first).toBe(second);
    signedOut.resolve();
    await rejected;
    await first;
    expect(legacy).toHaveBeenCalledTimes(1);
  });
  it("method switching aborts pre-POST CSRF preparation and no stale exchange is accepted", async () => {
    user.emailVerified = true;
    const csrf = deferred<Response>();
    fetchMock.mockReturnValue(csrf.promise);
    const login = client.submitFirebaseEmail("login", draft),
      rejected = expect(login).rejects.toMatchObject({ name: "AbortError" });
    await tick();
    bridge.cancelFirebaseAction();
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
    csrf.resolve(response({ csrfToken: "late-csrf" }));
    await rejected;
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(exchanged).not.toHaveBeenCalled();
  });
  it("bridge cleanup unsubscribes provider and cancels renewal timer", async () => {
    user.emailVerified = true;
    sdk.auth.currentUser = user;
    await bridge.restoreFirebaseSession();
    cleanup?.();
    cleanup = undefined;
    expect(sdk.unsubscribe).toHaveBeenCalledTimes(1);
    const count = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(fetchMock).toHaveBeenCalledTimes(count);
  });
  it("source uses only modular Auth, no manual native/provider token storage or fabricated verification routes", () => {
    const source =
      readFileSync("client/src/components/auth/firebase-session.ts", "utf8") +
      readFileSync(
        "client/src/components/auth/firebase-auth-client.ts",
        "utf8"
      );
    expect(source).toContain('from "firebase/app"');
    expect(source).toContain('from "firebase/auth"');
    for (const forbidden of [
      "firebase/firestore",
      "firebase/storage",
      "sessionStorage",
      "document.cookie",
      "/api/auth/verify",
      "actionCodeSettings",
    ])
      expect(source).not.toContain(forbidden);
  });
});

describe("cross-tab Firebase cookie coordination", () => {
  it("two isolated runtimes drain an already dispatched Set-Cookie before native logout", async () => {
    const tabs = mockTabCoordination();
    user.emailVerified = true;
    sdk.auth.currentUser = user;
    const other = await secondTab();
    const session = deferred<Response>();
    fetchMock.mockImplementation(async path =>
      path === "/api/auth/csrf"
        ? response({ csrfToken: "csrf" })
        : path === "/api/auth/firebase/session"
          ? session.promise
          : response({ ok: true })
    );
    const login = bridge.runFirebaseAction(intent =>
      bridge.exchangeFirebaseSession(user, intent)
    );
    const rejected = expect(login).rejects.toMatchObject({
      name: "AbortError",
    });
    await tick();
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      "/api/auth/csrf",
      "/api/auth/firebase/session",
    ]);
    const logout = other.runtime.logoutMemberSessions(
      vi.fn().mockResolvedValue(undefined)
    );
    tabs.deliverMessages();
    await tick();
    expect(
      fetchMock.mock.calls.some(([path]) => path === "/api/auth/logout")
    ).toBe(false);
    session.resolve(
      response({ ok: true, expiresAt: Date.now() + 55 * 60 * 1000 })
    );
    await rejected;
    await logout;
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      "/api/auth/csrf",
      "/api/auth/firebase/session",
      "/api/auth/csrf",
      "/api/auth/logout",
    ]);
    expect(exchanged).not.toHaveBeenCalled();
    expect(tabs.maximumActive()).toBe(1);
    expect(
      new Set(tabs.locks.request.mock.calls.map(([name]) => name))
    ).toEqual(new Set(["respawn-auth-cookie"]));
    expect(sdk.auth.currentUser).toBe(user); // The two provider runtimes are independent.
    other.firstListener?.(user);
    await bridge.restoreFirebaseSession();
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
  it("reads a shared logout epoch before delayed channel delivery and allows only a new explicit login", async () => {
    const tabs = mockTabCoordination();
    user.emailVerified = true;
    sdk.auth.currentUser = user;
    const other = await secondTab();
    const proof = deferred<string>();
    sdk.getIdToken.mockReturnValue(proof.promise);
    const login = bridge.runFirebaseAction(intent =>
      bridge.exchangeFirebaseSession(user, intent)
    );
    const rejected = expect(login).rejects.toMatchObject({
      name: "AbortError",
    });
    await tick();
    await other.runtime.logoutMemberSessions(
      vi.fn().mockResolvedValue(undefined)
    );
    proof.resolve("late-provider-proof");
    await rejected;
    expect(
      fetchMock.mock.calls.some(
        ([path]) => path === "/api/auth/firebase/session"
      )
    ).toBe(false);
    sdk.getIdToken.mockResolvedValue("new-explicit-proof");
    await bridge.runFirebaseAction(async intent => {
      await bridge.exchangeFirebaseSession(user, intent);
      bridge.acceptFirebaseSession(intent);
    });
    const count = fetchMock.mock.calls.length;
    tabs.deliverMessages();
    tabs.deliverStorage();
    await tick();
    expect(vi.getTimerCount()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(count);
    const stored = JSON.parse(tabs.storage.getItem("respawn-auth-logout")!);
    expect(stored).toEqual({ id: expect.any(String) });
    expect(tabs.storage.getItem("respawn-auth-restore")).toBe(stored.id);
    expect(Object.keys(stored)).toEqual(["id"]);
    expect(JSON.stringify(tabs.storage.setItem.mock.calls)).not.toMatch(
      /proof|mock-uid|outlook|password/
    );
  });
  it("an acceptance write racing a newer logout cannot overwrite or reenable its epoch", async () => {
    const tabs = mockTabCoordination();
    await bridge.logoutMemberSessions(vi.fn().mockResolvedValue(undefined));
    user.emailVerified = true;
    sdk.auth.currentUser = user;
    const write = tabs.storage.setItem.getMockImplementation()!;
    tabs.storage.setItem.mockImplementation((key, value) => {
      if (key === "respawn-auth-restore") {
        // Another browser thread writes logout after the intent's final assert.
        write("respawn-auth-logout", JSON.stringify({ id: "newer-logout" }));
      }
      return write(key, value);
    });
    await bridge.runFirebaseAction(async intent => {
      await bridge.exchangeFirebaseSession(user, intent);
      bridge.acceptFirebaseSession(intent);
    });
    expect(tabs.storage.getItem("respawn-auth-restore")).not.toBe(
      "newer-logout"
    );
    expect(JSON.parse(tabs.storage.getItem("respawn-auth-logout")!)).toEqual({
      id: "newer-logout",
    });
    const other = await secondTab();
    other.provider.currentUser = user;
    const count = fetchMock.mock.calls.length;
    await other.runtime.restoreFirebaseSession();
    await bridge.restoreFirebaseSession();
    expect(fetchMock).toHaveBeenCalledTimes(count);
    expect(vi.getTimerCount()).toBe(0);
  });
  it("an explicit Manus method switch consumes an earlier logout epoch before creating its intent", async () => {
    const tabs = mockTabCoordination();
    tabs.storage.setItem(
      "respawn-auth-logout",
      JSON.stringify({ id: "prior-logout" })
    );
    sdk.auth.currentUser = user;
    await expect(bridge.prepareManusLogin()).resolves.toBeUndefined();
    expect(sdk.auth.currentUser).toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("a logout notice cancels a stale queued exchange when Web Locks becomes available", async () => {
    const tabs = mockTabCoordination();
    const held = deferred<void>();
    const heldLock = tabs.locks.request(
      "respawn-auth-cookie",
      () => held.promise
    );
    user.emailVerified = true;
    sdk.auth.currentUser = user;
    const other = await secondTab();
    const login = bridge.runFirebaseAction(intent =>
      bridge.exchangeFirebaseSession(user, intent)
    );
    const rejected = expect(login).rejects.toMatchObject({
      name: "AbortError",
    });
    await tick();
    const logout = other.runtime.logoutMemberSessions(
      vi.fn().mockResolvedValue(undefined)
    );
    tabs.deliverMessages();
    await tick();
    held.resolve();
    await heldLock;
    await rejected;
    await logout;
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      "/api/auth/csrf",
      "/api/auth/logout",
    ]);
  });
  it("Google popup starts synchronously even while another tab holds the cookie lock", async () => {
    const tabs = mockTabCoordination();
    const held = deferred<void>();
    const heldLock = tabs.locks.request(
      "respawn-auth-cookie",
      () => held.promise
    );
    user.emailVerified = true;
    const login = client.submitFirebaseGoogle();
    expect(sdk.signInWithPopup).toHaveBeenCalledTimes(1);
    await tick();
    expect(fetchMock).not.toHaveBeenCalled();
    held.resolve();
    await heldLock;
    await expect(login).resolves.toEqual({ status: "verified" });
  });
  it.each([false, true])(
    "channel-only logout notices cancel midaction with denied storage (locks unavailable=%s)",
    async noLocks => {
      const tabs = mockTabCoordination({ storageDenied: true });
      if (noLocks) vi.stubGlobal("navigator", {});
      user.emailVerified = true;
      sdk.auth.currentUser = user;
      const other = await secondTab();
      const proof = deferred<string>();
      sdk.getIdToken.mockReturnValue(proof.promise);
      const login = bridge.runFirebaseAction(intent =>
        bridge.exchangeFirebaseSession(user, intent)
      );
      const rejected = expect(login).rejects.toMatchObject({
        name: "AbortError",
      });
      await tick();
      await other.runtime.logoutMemberSessions(
        vi.fn().mockResolvedValue(undefined)
      );
      tabs.deliverMessages();
      proof.resolve("late-proof");
      await rejected;
      expect(
        fetchMock.mock.calls.some(
          ([path]) => path === "/api/auth/firebase/session"
        )
      ).toBe(false);
      if (noLocks) expect(tabs.locks.request).not.toHaveBeenCalled();
    }
  );
  it("storage-event fallback suppresses restoration and clears scheduled renewal without BroadcastChannel", async () => {
    const tabs = mockTabCoordination({ channelUnavailable: true });
    user.emailVerified = true;
    sdk.auth.currentUser = user;
    await bridge.restoreFirebaseSession();
    expect(vi.getTimerCount()).toBe(1);
    const other = await secondTab();
    await other.runtime.logoutMemberSessions(
      vi.fn().mockResolvedValue(undefined)
    );
    tabs.deliverStorage();
    expect(vi.getTimerCount()).toBe(0);
    const count = fetchMock.mock.calls.length;
    other.firstListener?.(user);
    await vi.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(fetchMock).toHaveBeenCalledTimes(count);
    expect(tabs.channels.size).toBe(0);
  });
  it("a newly loaded runtime honors the shared logout marker until an explicit confirmed login", async () => {
    mockTabCoordination();
    await bridge.logoutMemberSessions(vi.fn().mockResolvedValue(undefined));
    const other = await secondTab();
    user.emailVerified = true;
    other.provider.currentUser = user;
    const count = fetchMock.mock.calls.length;
    await other.runtime.restoreFirebaseSession();
    expect(fetchMock).toHaveBeenCalledTimes(count);
    await other.runtime.runFirebaseAction(async intent => {
      await other.runtime.exchangeFirebaseSession(user, intent);
      other.runtime.acceptFirebaseSession(intent);
    });
    expect(other.refresh).toHaveBeenCalledTimes(1);
  });
  it("login and truthful logout still work when all cross-tab browser facilities are unavailable", async () => {
    const tabs = mockTabCoordination({
      storageDenied: true,
      channelUnavailable: true,
    });
    vi.stubGlobal("navigator", {});
    user.emailVerified = true;
    await expect(client.submitFirebaseGoogle()).resolves.toEqual({
      status: "verified",
    });
    await expect(
      bridge.logoutMemberSessions(vi.fn().mockResolvedValue(undefined))
    ).resolves.toBeUndefined();
    expect(tabs.locks.request).not.toHaveBeenCalled();
    expect(tabs.channels.size).toBe(0);
    expect(sdk.auth.currentUser).toBeNull();
  });
  it("lock rejection is truthful and never falls back to a duplicate uncoordinated POST", async () => {
    const tabs = mockTabCoordination();
    tabs.locks.request.mockRejectedValue(new Error("Lock unavailable"));
    user.emailVerified = true;
    await expect(client.submitFirebaseGoogle()).rejects.toThrow(
      "Lock unavailable"
    );
    expect(fetchMock).not.toHaveBeenCalled();
    expect(exchanged).not.toHaveBeenCalled();
  });
  it("cleanup closes channels and removes shared logout listeners", () => {
    const tabs = mockTabCoordination();
    expect(tabs.channels.size).toBe(1);
    expect(tabs.storageListeners.size).toBe(1);
    cleanup?.();
    cleanup = undefined;
    expect(tabs.channels.size).toBe(0);
    expect(tabs.storageListeners.size).toBe(0);
  });
});
