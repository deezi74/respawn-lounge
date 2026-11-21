import { OAUTH_STATE_COOKIE, encodeOAuthState } from "@shared/const";
import { prepareManusLogin } from "@/components/auth/firebase-session";
export { COOKIE_NAME, ONE_YEAR_MS } from "@shared/const";
export const MANUAL_AUTH_EVENT = "respawn:manual-auth";
// Only clear the legacy Preview fallback after successful replacement/logout,
// never during render, page load, or merely visiting the account chooser.
export function clearLegacyManusSession() {
  try {
    sessionStorage.removeItem("manus-cookie");
    localStorage.removeItem("manus-runtime-user-info");
  } catch {}
  if (typeof window !== "undefined")
    window.dispatchEvent(new Event(MANUAL_AUTH_EVENT));
}
export const startLogin = () => {
  window.location.href = "/auth?mode=login";
};
export const startSignup = () => {
  window.location.href = "/auth?mode=signup";
};
// Start the optional existing Manus OAuth login from an event handler only.
// Mint a new one-time nonce immediately before navigation, never during render.
export const startManusLogin = async () => {
  const oauthPortalUrl = window.__MANUS_CONFIG__?.oauthPortalUrl;
  const appId = window.__MANUS_CONFIG__?.projectId;
  if (!oauthPortalUrl || !appId)
    throw new Error("Manus login is not configured");
  await prepareManusLogin();
  const redirectUri = `${window.location.origin}/api/oauth/callback`;
  const nonce = crypto.randomUUID();
  document.cookie = `${OAUTH_STATE_COOKIE}=${nonce}; Path=/; Max-Age=600; SameSite=None; Secure`;
  const state = encodeOAuthState({ redirectUri, nonce });
  const url = new URL(`${oauthPortalUrl}/app-auth`);
  url.searchParams.set("appId", appId);
  url.searchParams.set("redirectUri", redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("responseType", "code");
  window.location.href = url.toString();
};
