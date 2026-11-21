import { getApps, initializeApp } from "firebase/app";
import {
  getAuth,
  getIdToken,
  getIdTokenResult,
  onIdTokenChanged,
  signOut,
  type Auth,
  type User,
} from "firebase/auth";
import {
  authRequest,
  getMemberCsrf,
  getMemberAuthOptions,
  type MemberAuthOptions,
} from "./member-auth-client";

type AppIdentity = { loginMethod: string | null } | null;
type Dependencies = {
  currentIdentity: () => Promise<AppIdentity>;
  exchanged: () => Promise<void>;
};
export type FirebaseIntent = { generation: number; signal: AbortSignal };
const INITIAL_STATE = { restoring: false, loggingOut: false, error: "" };
let state = INITIAL_STATE;
const listeners = new Set<() => void>();
let auth: Auth | null = null;
let dependencies: Dependencies | null = null;
let unsubscribeProvider: (() => void) | null = null;
let generation = 0;
let suppressed = false;
let intentController = new AbortController();
let timer: ReturnType<typeof setTimeout> | undefined;
let cookieQueue: Promise<unknown> = Promise.resolve();
const actions = new Set<Promise<unknown>>();
const exchanges = new Map<string, Promise<number>>();
let lastProof: { uid: string; token: string; expiresAt: number } | null = null;
let logoutPromise: Promise<void> | null = null;
let methodSwitchPromise: Promise<void> | null = null;
// One origin-wide lock for cookie writers; provider popups never wait on it.
const COOKIE_LOCK = "respawn-auth-cookie";
const LOGOUT_NOTICE = "respawn-auth-logout";
const RESTORE_NOTICE = "respawn-auth-restore";
type LogoutNotice = { id: string };
let sharedLogoutId: string | null = null;
let channel: BroadcastChannel | null = null;
let disconnectCoordination: (() => void) | null = null;
let providerSignOutDepth = 0;

function readLogoutNotice(value: string | null): LogoutNotice | null {
  if (!value || value.length > 512) return null;
  try {
    const notice = JSON.parse(value);
    return notice &&
      typeof notice.id === "string" &&
      notice.id.length > 0 &&
      notice.id.length <= 128
      ? { id: notice.id }
      : null;
  } catch {
    return null;
  }
}
function storedLogoutNotice() {
  try {
    return readLogoutNotice(localStorage.getItem(LOGOUT_NOTICE));
  } catch {
    return null; // Storage can be denied in embedded/private browsing.
  }
}
function automaticRestoreAllowed(id: string) {
  try {
    return localStorage.getItem(RESTORE_NOTICE) === id;
  } catch {
    return false;
  }
}
function suppressFirebaseSession() {
  suppressed = true;
  invalidateIntent();
  lastProof = null;
  publish({ restoring: false });
}
function receiveLogoutNotice(id: string) {
  if (id === sharedLogoutId) return;
  sharedLogoutId = id;
  suppressFirebaseSession();
}
function syncLogoutNotice() {
  const notice = storedLogoutNotice();
  if (notice) receiveLogoutNotice(notice.id);
}
function connectTabCoordination() {
  if (
    disconnectCoordination ||
    typeof window === "undefined" ||
    typeof window.addEventListener !== "function"
  )
    return;
  const notice = storedLogoutNotice();
  if (notice) {
    if (notice.id !== sharedLogoutId) {
      sharedLogoutId = notice.id;
      if (!automaticRestoreAllowed(notice.id)) suppressFirebaseSession();
    }
  }
  const storageListener = (event: StorageEvent) => {
    if (event.key !== LOGOUT_NOTICE) return;
    const next = readLogoutNotice(event.newValue);
    if (next) syncLogoutNotice(); // Read the latest value, not a delayed event.
  };
  window.addEventListener("storage", storageListener);
  try {
    if (typeof BroadcastChannel !== "undefined") {
      channel = new BroadcastChannel(LOGOUT_NOTICE);
      channel.onmessage = event => {
        const value: unknown = event.data;
        if (
          value &&
          typeof value === "object" &&
          "type" in value &&
          value.type === "logout" &&
          "id" in value &&
          typeof value.id === "string" &&
          value.id.length > 0 &&
          value.id.length <= 128
        ) {
          // Storage also catches notices before the asynchronous channel event.
          const current = storedLogoutNotice();
          receiveLogoutNotice(current?.id ?? value.id);
        }
      };
    }
  } catch {
    channel = null; // The storage event remains a best-effort fallback.
  }
  disconnectCoordination = () => {
    window.removeEventListener("storage", storageListener);
    channel?.close();
    channel = null;
    disconnectCoordination = null;
  };
}
function announceLogout() {
  connectTabCoordination();
  suppressFirebaseSession();
  const id =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random()}`;
  sharedLogoutId = id;
  // This is only a logout epoch/automatic-restore flag, never a token or identity.
  try {
    localStorage.setItem(LOGOUT_NOTICE, JSON.stringify({ id }));
  } catch {
    /* Cross-tab notices are best effort; server revocation is authoritative. */
  }
  try {
    channel?.postMessage({ type: "logout", id });
  } catch {
    /* A denied/closed channel must not prevent real server logout. */
  }
}

export const subscribeFirebaseSession = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
export const getFirebaseSessionState = () => state;
export const getFirebaseServerState = () => INITIAL_STATE;
function publish(patch: Partial<typeof state>) {
  state = { ...state, ...patch };
  listeners.forEach(listener => listener());
}
function clearRenewal() {
  clearTimeout(timer);
  timer = undefined;
}
function invalidateIntent() {
  generation += 1;
  intentController.abort();
  intentController = new AbortController();
  clearRenewal();
  return { generation, signal: intentController.signal };
}
export function assertFirebaseIntent(intent: FirebaseIntent, user?: User) {
  syncLogoutNotice();
  if (
    intent.generation !== generation ||
    intent.signal.aborted ||
    (user && (auth?.currentUser?.uid !== user.uid || auth.currentUser !== user))
  ) {
    throw new DOMException("Account action cancelled.", "AbortError");
  }
}
export function prepareFirebase(options: MemberAuthOptions): Auth | null {
  connectTabCoordination();
  if (!options.firebase) return null;
  const config = options.firebase;
  // A named Auth-only app avoids interfering with any platform integration.
  const name = `respawn-auth-${config.projectId}`;
  const app =
    getApps().find(candidate => candidate.name === name) ??
    initializeApp(config, name);
  const next = getAuth(app);
  if (auth && auth !== next)
    throw new Error("Account configuration changed. Reload before signing in.");
  auth = next;
  return auth;
}
export function requireFirebaseAuth(): Auth {
  if (!auth)
    throw new Error(
      "Sign-in is not connected yet. The owner needs to finish account setup."
    );
  return auth;
}
function serializeCookie<T>(operation: () => Promise<T>): Promise<T> {
  const coordinated = async (): Promise<T> => {
    const locks =
      typeof navigator !== "undefined" ? navigator.locks : undefined;
    // Do not retry a rejected lock request: that would hide failures or repeat POSTs.
    return locks
      ? await locks.request(COOKIE_LOCK, operation)
      : await operation();
  };
  const result = cookieQueue.then(coordinated, coordinated);
  cookieQueue = result.catch(() => undefined);
  return result;
}
function scheduleRenewal(
  user: User,
  expiresAt: number,
  proofExpiresAt: number
) {
  clearRenewal();
  const renewAt =
    Math.min(expiresAt, proofExpiresAt, Date.now() + 60 * 60 * 1000) -
    5 * 60 * 1000;
  timer = setTimeout(
    () => {
      void restoreFirebaseSession(true);
    },
    Math.max(30_000, renewAt - Date.now())
  );
}

export async function exchangeFirebaseSession(
  user: User,
  intent: FirebaseIntent,
  forceRefresh = true
): Promise<number> {
  assertFirebaseIntent(intent, user);
  if (!user.emailVerified)
    throw new Error("Verify your email before joining Respawn.");
  const token = await getIdToken(user, forceRefresh);
  assertFirebaseIntent(intent, user);
  // The SDK's token result supplies expiry; no manual JWT/token persistence.
  const result = await getIdTokenResult(user);
  const proofExpiresAt = Date.parse(result.expirationTime);
  assertFirebaseIntent(intent, user);
  if (
    !user.emailVerified ||
    !Number.isFinite(proofExpiresAt) ||
    proofExpiresAt <= Date.now()
  ) {
    throw new Error("Your sign-in proof expired. Please sign in again.");
  }
  if (
    lastProof?.uid === user.uid &&
    lastProof.token === token &&
    lastProof.expiresAt > Date.now() + 30_000
  )
    return lastProof.expiresAt;
  const key = `${intent.generation}:${user.uid}:${token}`;
  const existing = exchanges.get(key);
  if (existing) return existing;
  const operation = serializeCookie(async () => {
    assertFirebaseIntent(intent, user);
    const csrfToken = await getMemberCsrf(intent.signal);
    assertFirebaseIntent(intent, user);
    // Abort preparation on method/logout changes. Once a cookie-setting POST has
    // been dispatched, drain it before logout: aborting fetch cannot undo Set-Cookie.
    const value = await authRequest("/firebase/session", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Respawn-CSRF": csrfToken,
      },
      body: JSON.stringify({ idToken: token }),
    });
    assertFirebaseIntent(intent, user);
    if (
      !value ||
      typeof value !== "object" ||
      !("ok" in value) ||
      value.ok !== true ||
      !("expiresAt" in value) ||
      typeof value.expiresAt !== "number" ||
      value.expiresAt <= Date.now() ||
      value.expiresAt >
        Math.min(proofExpiresAt, Date.now() + 60 * 60 * 1000) + 5_000
    ) {
      throw new Error("Sign-in was not confirmed. Please try again.");
    }
    lastProof = { uid: user.uid, token, expiresAt: value.expiresAt };
    await dependencies?.exchanged();
    assertFirebaseIntent(intent, user);
    publish({ error: "" });
    if (!suppressed) scheduleRenewal(user, value.expiresAt, proofExpiresAt);
    return value.expiresAt;
  });
  exchanges.set(key, operation);
  try {
    return await operation;
  } finally {
    exchanges.delete(key);
  }
}

// Calls the operation immediately, preserving browser activation for Google popup.
// One manual method is active at a time; stale SDK operations drain before signOut.
export function runFirebaseAction<T>(
  operation: (intent: FirebaseIntent) => Promise<T>
): Promise<T> {
  connectTabCoordination();
  syncLogoutNotice();
  if (actions.size || logoutPromise || methodSwitchPromise)
    return Promise.reject(
      new Error("An account action is still finishing. Please wait.")
    );
  suppressed = true;
  const intent = invalidateIntent();
  publish({ error: "", restoring: false });
  let pending: Promise<T>;
  try {
    pending = operation(intent);
  } catch (error) {
    pending = Promise.reject(error);
  }
  actions.add(pending);
  void pending.finally(() => actions.delete(pending)).catch(() => undefined);
  return pending;
}
export function cancelFirebaseAction() {
  suppressed = true;
  invalidateIntent();
}
export function acceptFirebaseSession(intent: FirebaseIntent) {
  assertFirebaseIntent(intent);
  suppressed = false;
  // Only an explicit, confirmed login permits automatic restoration after logout.
  // Never overwrite the logout epoch: another tab can log out between the assert
  // and this write. An old acceptance then cannot match/enable that newer epoch.
  if (sharedLogoutId) {
    try {
      localStorage.setItem(RESTORE_NOTICE, sharedLogoutId);
    } catch {
      /* Local explicit login still works without storage. */
    }
  }
  if (auth?.currentUser && lastProof)
    scheduleRenewal(auth.currentUser, lastProof.expiresAt, lastProof.expiresAt);
}

export async function restoreFirebaseSession(forceRefresh = false) {
  syncLogoutNotice();
  const user = auth?.currentUser;
  if (
    suppressed ||
    actions.size ||
    logoutPromise ||
    !user?.emailVerified ||
    !dependencies
  )
    return;
  const intent = { generation, signal: intentController.signal };
  publish({ restoring: true, error: "" });
  try {
    // Always consult the actual app identity, not stale cached provider storage.
    // A legacy member must never be replaced by a persisted Firebase account.
    const identity = await dependencies.currentIdentity();
    assertFirebaseIntent(intent, user);
    if (identity && identity.loginMethod !== "respawn-firebase") {
      suppressed = true;
      clearRenewal();
      return;
    }
    if (!identity) lastProof = null;
    await exchangeFirebaseSession(user, intent, forceRefresh);
  } catch (error) {
    if (
      intent.generation === generation &&
      !(error instanceof DOMException && error.name === "AbortError")
    ) {
      clearRenewal();
      publish({
        error:
          "Your Respawn session could not be restored. Try again or sign in. " +
          firebaseErrorMessage(error),
      });
    }
  } finally {
    if (intent.generation === generation) publish({ restoring: false });
  }
}
export function connectFirebaseBridge(
  options: MemberAuthOptions,
  next: Dependencies
) {
  dependencies = next;
  const provider = prepareFirebase(options);
  if (provider && !unsubscribeProvider) {
    let hadProviderUser = Boolean(provider.currentUser);
    let initialProviderEvent = true;
    unsubscribeProvider = onIdTokenChanged(
      provider,
      user => {
        const initial = initialProviderEvent;
        initialProviderEvent = false;
        if (!user) {
          // The SDK's initial signed-out snapshot is not a new sign-out. A popup
          // may already be running before that asynchronous snapshot arrives.
          if (initial && !hadProviderUser && actions.size) return;
          hadProviderUser = false;
          // Owned signOut already invalidated work. Never start logout or acquire
          // a cookie lock here: this callback runs inside the operation we await.
          // Do not rebroadcast SDK null: another tab's Manus method switch can
          // cause it without requesting native logout, and must not be cancelled.
          if (!providerSignOutDepth) suppressFirebaseSession();
          return;
        }
        hadProviderUser = true;
        if (!suppressed && !actions.size && user?.emailVerified)
          void restoreFirebaseSession();
      },
      error => publish({ error: firebaseErrorMessage(error), restoring: false })
    );
  }
  return () => {
    unsubscribeProvider?.();
    unsubscribeProvider = null;
    dependencies = null;
    clearRenewal();
    disconnectCoordination?.();
  };
}
async function drainProviderAndCookies() {
  await Promise.allSettled([...actions]);
  await cookieQueue;
}
async function ensureFirebaseForSignOut() {
  // auth.me may finish before the app's initial options request. A logout must
  // still sign out persisted Firebase, rather than skipping it during that race.
  if (!auth) prepareFirebase(await getMemberAuthOptions());
}
async function signOutFirebaseProvider() {
  if (!auth) return;
  providerSignOutDepth += 1;
  try {
    await signOut(auth);
  } finally {
    providerSignOutDepth -= 1;
  }
}
export function prepareManusLogin(): Promise<void> {
  if (logoutPromise)
    return Promise.reject(
      new Error("Sign-out is still finishing. Please wait.")
    );
  if (methodSwitchPromise) return methodSwitchPromise;
  connectTabCoordination();
  syncLogoutNotice();
  suppressed = true;
  const intent = invalidateIntent();
  publish({ restoring: false });
  methodSwitchPromise = (async () => {
    await drainProviderAndCookies();
    await ensureFirebaseForSignOut();
    assertFirebaseIntent(intent);
    await signOutFirebaseProvider();
    assertFirebaseIntent(intent);
    lastProof = null;
    // Do not revoke/clear the app cookie here. Only a verified legacy callback
    // may replace a native session, preserving identity when OAuth is cancelled.
  })().finally(() => {
    methodSwitchPromise = null;
  });
  return methodSwitchPromise;
}
export function logoutMemberSessions(
  legacyLogout: () => Promise<unknown>
): Promise<void> {
  if (logoutPromise) return logoutPromise;
  announceLogout();
  publish({ loggingOut: true, restoring: false, error: "" });
  logoutPromise = (async () => {
    await drainProviderAndCookies();
    if (methodSwitchPromise) await Promise.allSettled([methodSwitchPromise]);
    await ensureFirebaseForSignOut();
    await signOutFirebaseProvider();
    lastProof = null;
    await serializeCookie(async () => {
      // Invalidate work that began in another tab while this logout was waiting
      // for a dispatched exchange. The lock is held through native revocation.
      announceLogout();
      const csrfToken = await getMemberCsrf();
      const value = await authRequest("/logout", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Respawn-CSRF": csrfToken,
        },
      });
      if (
        !value ||
        typeof value !== "object" ||
        !("ok" in value) ||
        value.ok !== true
      )
        throw new Error("Sign-out was not confirmed. Please try again.");
      await legacyLogout();
    });
  })()
    .catch(error => {
      publish({
        error:
          "Sign-out could not be completed. " + firebaseErrorMessage(error),
      });
      throw error;
    })
    .finally(() => {
      logoutPromise = null;
      publish({ loggingOut: false });
    });
  return logoutPromise;
}

export function firebaseErrorMessage(error: unknown): string {
  const code =
    error && typeof error === "object" && "code" in error
      ? String(error.code)
      : "";
  switch (code) {
    case "auth/popup-blocked":
      return "Your browser blocked Google sign-in. Allow popups, or open Respawn in a regular browser instead of an in-app WebView.";
    case "auth/popup-closed-by-user":
    case "auth/cancelled-popup-request":
      return "Google sign-in was cancelled. Try again when you are ready.";
    case "auth/operation-not-supported-in-this-environment":
      return "Google popup sign-in is not supported here. Open Respawn in a regular browser, or use email and password.";
    case "auth/unauthorized-domain":
    case "auth/operation-not-allowed":
    case "auth/invalid-api-key":
    case "auth/app-not-authorized":
    case "auth/configuration-not-found":
      return "This sign-in method needs owner setup. Try another available method or contact the Lounge owner.";
    case "auth/too-many-requests":
    case "auth/quota-exceeded":
      return "Too many account requests right now. Please wait and try again later.";
    case "auth/network-request-failed":
      return "The account service could not be reached. Check your connection and try again.";
    case "auth/invalid-credential":
    case "auth/wrong-password":
    case "auth/user-not-found":
      return "Invalid email or password. Please try again.";
    case "auth/email-already-in-use":
      return "This email may already have an account. Try signing in or resetting your password.";
    case "auth/weak-password":
      return "Choose a stronger password of 12–128 characters.";
    case "auth/user-disabled":
      return "This account is unavailable. Contact the Lounge owner.";
    case "auth/account-exists-with-different-credential":
      return "This email uses another sign-in method. Sign in with that method; accounts are not automatically linked.";
    default:
      return code
        ? "The account request could not be completed. Please try again or contact the Lounge owner."
        : error instanceof Error
          ? error.message
          : "The account request could not be completed. Please try again.";
  }
}
