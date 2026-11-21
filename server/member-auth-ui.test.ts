import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeOAuthState, OAUTH_STATE_COOKIE } from "../shared/const";
import {
  clearLegacyManusSession,
  startLogin,
  startManusLogin,
  startSignup,
} from "../client/src/const";
import MemberAuthPanel, {
  GOOGLE_AUTH_ERROR,
} from "../client/src/components/auth/MemberAuthPanel";
import {
  getMemberAuthOptions,
  getMemberCsrf,
  normalizeMemberEmail,
  validateMemberAuth,
  type MemberAuthDraft,
  type MemberAuthOptions,
} from "../client/src/components/auth/member-auth-client";

const read = (path: string) => readFileSync(path, "utf8");
const draft: MemberAuthDraft = {
  name: "Gamer",
  email: "gamer@example.com",
  password: "a unique respawn password",
  confirmPassword: "a unique respawn password",
};
const config = {
  apiKey: "public-test-key",
  authDomain: "test-project.firebaseapp.com",
  projectId: "test-project",
  appId: "public-test-app",
};
const options: MemberAuthOptions = {
  provider: "firebase",
  firebase: config,
  emailAvailable: true,
  googleAvailable: false,
  manusAvailable: false,
  emailVerificationAvailable: true,
  passwordResetAvailable: true,
};
const response = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { "Content-Type": "application/json" },
  });
const render = (props: Partial<Parameters<typeof MemberAuthPanel>[0]> = {}) =>
  renderToStaticMarkup(
    createElement(MemberAuthPanel, {
      mode: "signup",
      options,
      onModeChange: () => {},
      onRetry: () => {},
      ...props,
    })
  );
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("independent member form validation", () => {
  it.each([
    "player@gmail.com",
    "player@outlook.com",
    "player@yahoo.com",
    "player+clips@community.games",
    "player@example.co.uk",
  ])("accepts any valid mailbox %s without a provider restriction", email => {
    expect(validateMemberAuth("signup", { ...draft, email })).toEqual({});
  });
  it("normalizes outer spaces and case without trimming passwords", () => {
    expect(normalizeMemberEmail("  GAMER@Outlook.COM ")).toBe(
      "gamer@outlook.com"
    );
    expect(
      validateMemberAuth("signup", {
        ...draft,
        name: "  Gamer  ",
        email: "  GAMER@Outlook.COM ",
      })
    ).toEqual({});
  });
  it("counts Unicode code points consistently with local safe bounds", () => {
    const password = "\u{1F3AE}".repeat(128);
    expect(
      validateMemberAuth("signup", {
        ...draft,
        name: "\u{1F3AE}".repeat(60),
        password,
        confirmPassword: password,
      })
    ).toEqual({});
    expect(
      validateMemberAuth("signup", { ...draft, name: "\u{1F3AE}".repeat(61) })
        .name
    ).toBeTruthy();
    for (const length of [11, 129])
      expect(
        validateMemberAuth("login", {
          ...draft,
          password: "\u{1F3AE}".repeat(length),
        }).password
      ).toBeTruthy();
  });
  it("checks name, mailbox, password boundaries and confirmation", () => {
    for (const name of ["", " ", "x".repeat(61), "<script>", "bad\u0000name"])
      expect(
        validateMemberAuth("signup", { ...draft, name }).name
      ).toBeTruthy();
    expect(
      validateMemberAuth("signup", { ...draft, name: "x".repeat(60) }).name
    ).toBeUndefined();
    for (const email of [
      "not-an-email",
      "a@",
      "a b@example.com",
      `${"a".repeat(244)}@example.com`,
    ])
      expect(
        validateMemberAuth("signup", { ...draft, email }).email
      ).toBeTruthy();
    for (const length of [11, 129])
      expect(
        validateMemberAuth("login", { ...draft, password: "x".repeat(length) })
          .password
      ).toBeTruthy();
    for (const length of [12, 128])
      expect(
        validateMemberAuth("signup", {
          ...draft,
          password: "x".repeat(length),
          confirmPassword: "x".repeat(length),
        })
      ).toEqual({});
    expect(
      validateMemberAuth("signup", { ...draft, confirmPassword: "different" })
        .confirmPassword
    ).toMatch(/match/);
    expect(
      validateMemberAuth("login", { ...draft, name: "", confirmPassword: "" })
    ).toEqual({});
  });
});

describe("truthful Firebase options and CSRF-only application client", () => {
  it("loads provider options and rejects malformed responses", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(response(options))
      .mockResolvedValueOnce(response({ googleAvailable: true }));
    vi.stubGlobal("fetch", fetchMock);
    const controller = new AbortController();
    expect(await getMemberAuthOptions(controller.signal)).toEqual(options);
    expect(fetchMock.mock.calls[0]).toEqual([
      "/api/auth/options",
      {
        signal: controller.signal,
        credentials: "same-origin",
        cache: "no-store",
      },
    ]);
    await expect(getMemberAuthOptions(controller.signal)).rejects.toThrow(
      /could not be loaded/
    );
  });
  it("accepts missing configuration only with disabled Firebase flags, preserving optional Manus", async () => {
    const disabled = {
      ...options,
      firebase: null,
      emailAvailable: false,
      googleAvailable: false,
      emailVerificationAvailable: false,
      passwordResetAvailable: false,
      manusAvailable: true,
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(response(disabled))
        .mockResolvedValueOnce(response({ ...disabled, emailAvailable: true }))
    );
    expect(await getMemberAuthOptions()).toEqual(disabled);
    await expect(getMemberAuthOptions()).rejects.toThrow(/could not be loaded/);
  });
  it("requires real browser-bound CSRF and propagates network errors", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(response({ csrfToken: "browser-csrf" }))
        .mockResolvedValueOnce(response({ csrfToken: "" }))
        .mockRejectedValueOnce(new Error("Offline"))
    );
    expect(await getMemberCsrf()).toBe("browser-csrf");
    await expect(getMemberCsrf()).rejects.toThrow(/secure form session/);
    await expect(getMemberCsrf()).rejects.toThrow("Offline");
  });
  it("does not expose a server-password sender or manual bearer/token storage", () => {
    const client = read("client/src/components/auth/member-auth-client.ts");
    expect(client).not.toContain("submitMemberAuth");
    expect(client).not.toContain('"/signup"');
    expect(client).not.toContain('"/login"');
    expect(client).not.toContain("setItem(");
    expect(client).not.toContain("Authorization");
  });
});

describe("member account rendered forms and reachable integration", () => {
  it("renders labeled any-email signup, confirmation, visibility and verification copy", () => {
    const markup = render();
    for (const text of [
      "Create account",
      "Sign in",
      "No Manus account needed.",
      "Gmail, Outlook, Yahoo",
      "Confirm Respawn password",
      "Show password",
      "requires a verification link",
      "Google — owner setup needed",
      "free Respawn account",
    ])
      expect(markup).toContain(text);
    for (const id of ["name", "email", "password", "confirm"]) {
      expect(markup).toContain(`for="member-auth-${id}"`);
      expect(markup).toContain(`id="member-auth-${id}"`);
    }
    expect(markup).toContain('type="email"');
    expect(markup).toContain('inputMode="email"');
    expect(markup).toContain('autoComplete="new-password"');
    expect(markup).toContain('aria-live="assertive"');
    expect(markup).not.toContain("Existing Manus account");
    expect(markup).not.toContain('type="checkbox"');
    expect(markup).not.toContain("Forgot password");
    expect(markup).not.toContain("currently unverified");
  });
  it("renders login with actual reset action and optional Manus, without signup-only fields", () => {
    const markup = render({
      mode: "login",
      options: { ...options, googleAvailable: true, manusAvailable: true },
    });
    expect(markup).toContain('autoComplete="current-password"');
    expect(markup).not.toContain('name="name"');
    expect(markup).not.toContain('name="confirmPassword"');
    expect(markup).toContain("Continue with Google");
    expect(markup).toContain("Existing Manus account");
    expect(markup).toContain("Never enter your Google password here.");
    expect(markup).toContain("Forgot password? Send a reset email");
  });
  it("renders unavailable email/Google/recovery honestly", () => {
    const markup = render({
      options: {
        ...options,
        firebase: null,
        emailAvailable: false,
        googleAvailable: false,
        emailVerificationAvailable: false,
        passwordResetAvailable: false,
      },
      mode: "login",
    });
    expect(markup).toContain("need owner setup");
    expect(markup).toContain("explore public spaces");
    expect(markup).toContain("<fieldset disabled");
    expect(markup).not.toContain("Forgot password");
  });
  it("renders helpful provider failure and unknown configuration", () => {
    const markup = render({
      providerError: true,
      options: null,
      optionsError: "Options could not be loaded.",
    });
    expect(markup).toContain(GOOGLE_AUTH_ERROR);
    expect(markup).toContain("Google availability unknown");
    expect(markup).toContain("Retry account options");
    expect(markup).toContain("<fieldset disabled");
    expect(markup).not.toContain("Google — owner setup needed");
  });
  it("keeps one real route, desktop/phone actions, fixed destination and SDK popup path", () => {
    const home = read("client/src/pages/Home.tsx"),
      app = read("client/src/App.tsx"),
      page = read("client/src/pages/Auth.tsx"),
      panel = read("client/src/components/auth/MemberAuthPanel.tsx");
    expect(app).toContain('<Route path="/auth" component={AuthPage} />');
    expect(app).toContain("<FirebaseSessionBridge />");
    const routes = JSON.parse(read("client/public/manus-routes.json")).routes;
    expect(
      routes.filter((route: { path: string }) => route.path === "/auth")
    ).toHaveLength(1);
    expect(
      new Set(routes.map((route: { path: string }) => route.path)).size
    ).toBe(routes.length);
    for (const className of [
      "member-auth-sidebar-actions",
      "member-auth-top-actions",
      "member-auth-unsigned",
    ])
      expect(home).toContain(className);
    expect(home.match(/onClick=\{startSignup\}/g)).toHaveLength(2);
    expect(home).toContain("Create account or sign in");
    expect(panel).toContain('window.location.href = "/profile"');
    expect(panel).not.toContain("/api/auth/google/start");
    expect(panel).toContain("submitFirebaseGoogle()");
    expect(panel).toContain("cancelFirebaseAction()");
    expect(panel).toContain("querySelector<HTMLInputElement>");
    expect(page).toContain("return () => controller.abort()");
    expect(page).toContain("prepareFirebase(value)");
    expect(page).toContain("key={`${mode}:${providerError}`}");
    expect(page).not.toContain('params.get("return');
  });
  it("preserves private identity partitioning and complete logout without manually persisting identities", () => {
    const hook = read("client/src/_core/hooks/useAuth.ts"),
      api = read("client/src/lib/app-api.ts");
    expect(hook).toContain("trpc.auth.me.useQuery");
    expect(hook).toContain("trpc.auth.logout.useMutation");
    expect(hook).toContain("await logoutMemberSessions");
    expect(hook).toContain("window.addEventListener(MANUAL_AUTH_EVENT");
    expect(hook).toContain('queryClient.removeQueries({ queryKey: ["app"] })');
    expect(hook).not.toContain("setItem(");
    expect(api).toContain('queryKey: ["app", user?.id ?? "anonymous", path]');
    const css = read("client/src/components/auth/member-auth.css");
    expect(css).toContain("@media (max-width: 560px)");
    expect(css).toContain("min-width: 0");
    expect(css).toContain("prefers-reduced-motion");
    expect(css).toContain(".member-auth-verification");
  });
});

describe("manual navigation preserves legacy identity and OAuth nonce", () => {
  function browser(configured = true) {
    const dispatchEvent = vi.fn(),
      removeItem = vi.fn();
    const location = { href: "", origin: "https://respawn.example" };
    const document = { cookie: "" };
    vi.stubGlobal("window", {
      location,
      dispatchEvent,
      __MANUS_CONFIG__: configured
        ? {
            oauthPortalUrl: "https://manus.example",
            projectId: "respawn-project",
          }
        : {},
    });
    vi.stubGlobal("document", document);
    vi.stubGlobal("sessionStorage", { removeItem });
    vi.stubGlobal("localStorage", { removeItem });
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation(async () =>
          response({
            provider: "firebase",
            firebase: null,
            emailAvailable: false,
            googleAvailable: false,
            manusAvailable: true,
            emailVerificationAvailable: false,
            passwordResetAvailable: false,
          })
        )
    );
    return { dispatchEvent, removeItem, location, document };
  }
  it.each([
    [startLogin, "/auth?mode=login"],
    [startSignup, "/auth?mode=signup"],
  ] as const)(
    "navigates to the chooser without clearing a legacy session or creating OAuth state",
    (start, href) => {
      const value = browser();
      start();
      expect(value.location.href).toBe(href);
      expect(value.document.cookie).toBe("");
      expect(value.removeItem).not.toHaveBeenCalled();
      expect(value.dispatchEvent).not.toHaveBeenCalled();
    }
  );
  it("awaits method switching, then preserves fresh one-time Manus nonce and exact secure state binding", async () => {
    const value = browser();
    await startManusLogin();
    const url = new URL(value.location.href),
      state = decodeOAuthState(url.searchParams.get("state")!);
    expect(url.origin + url.pathname).toBe("https://manus.example/app-auth");
    expect(url.searchParams.get("appId")).toBe("respawn-project");
    expect(url.searchParams.get("responseType")).toBe("code");
    expect(state.redirectUri).toBe(
      "https://respawn.example/api/oauth/callback"
    );
    expect(state.nonce).toMatch(/^[a-f0-9-]{36}$/);
    expect(value.document.cookie).toBe(
      `${OAUTH_STATE_COOKIE}=${state.nonce}; Path=/; Max-Age=600; SameSite=None; Secure`
    );
    await startManusLogin();
    expect(
      decodeOAuthState(new URL(value.location.href).searchParams.get("state")!)
        .nonce
    ).not.toBe(state.nonce);
    expect(value.removeItem).not.toHaveBeenCalled();
  });
  it("fails closed when Manus is not configured", async () => {
    const value = browser(false);
    await expect(startManusLogin()).rejects.toThrow(
      "Manus login is not configured"
    );
    expect(value.location.href).toBe("");
    expect(value.document.cookie).toBe("");
  });
  it("explicit successful legacy cleanup never writes or clears a native cookie", () => {
    const value = browser();
    clearLegacyManusSession();
    expect(value.document.cookie).toBe("");
    expect(value.removeItem.mock.calls).toEqual([
      ["manus-cookie"],
      ["manus-runtime-user-info"],
    ]);
  });
});
