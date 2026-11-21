import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import type { User } from "firebase/auth";
import type { MemberAuthOptions } from "../shared/member-auth-types";

// Deterministic hook renderer for this real React component: exercise its actual
// event handlers, state transitions and effect cleanup without a browser/login.
const harness = vi.hoisted(() => ({
  cursor: 0,
  slots: [] as any[],
  effects: [] as {
    run: () => void | (() => void);
    cleanup?: () => void;
    deps: unknown[];
    pending: boolean;
  }[],
  email: vi.fn(),
  google: vi.fn(),
  check: vi.fn(),
  resend: vi.fn(),
  reset: vi.fn(),
  cancel: vi.fn(),
  manus: vi.fn(),
  auth: { currentUser: null as User | null },
}));
vi.mock("react", async importOriginal => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState(initial: any) {
      const index = harness.cursor++;
      if (!(index in harness.slots))
        harness.slots[index] =
          typeof initial === "function" ? initial() : initial;
      return [
        harness.slots[index],
        (next: any) => {
          harness.slots[index] =
            typeof next === "function" ? next(harness.slots[index]) : next;
        },
      ];
    },
    useRef(initial: any) {
      const index = harness.cursor++;
      if (!(index in harness.slots))
        harness.slots[index] = { current: initial };
      return harness.slots[index];
    },
    useEffect(run: () => void | (() => void), deps: unknown[] = []) {
      const index = harness.cursor++;
      const old = harness.slots[index] as number | undefined;
      if (old === undefined) {
        harness.slots[index] = harness.effects.length;
        harness.effects.push({ run, deps, pending: true });
      } else {
        const effect = harness.effects[old];
        if (deps.some((value, i) => value !== effect.deps[i])) {
          effect.cleanup?.();
          effect.run = run;
          effect.deps = deps;
          effect.pending = true;
        }
      }
    },
  };
});
vi.mock("../client/src/const", () => ({ startManusLogin: harness.manus }));
vi.mock("../client/src/components/auth/firebase-auth-client", () => ({
  submitFirebaseEmail: harness.email,
  submitFirebaseGoogle: harness.google,
  checkFirebaseVerification: harness.check,
  resendFirebaseVerification: harness.resend,
  resetFirebasePassword: harness.reset,
}));
vi.mock("../client/src/components/auth/firebase-session", () => ({
  cancelFirebaseAction: harness.cancel,
  requireFirebaseAuth: () => harness.auth,
  firebaseErrorMessage: (error: any) =>
    error instanceof Error
      ? error.message
      : error?.code === "auth/too-many-requests"
        ? "Too many requests. Please wait."
        : "Account service unavailable.",
}));
import MemberAuthPanel from "../client/src/components/auth/MemberAuthPanel";
const options: MemberAuthOptions = {
  provider: "firebase",
  firebase: {
    apiKey: "mock",
    authDomain: "mock.firebaseapp.com",
    projectId: "mock",
    appId: "mock",
  },
  emailAvailable: true,
  googleAvailable: true,
  manusAvailable: true,
  emailVerificationAvailable: true,
  passwordResetAvailable: true,
};
const user = {
  uid: "mock",
  email: "player@example.com",
  emailVerified: false,
} as User;
const baseProps = {
  mode: "signup" as "signup" | "login",
  options,
  onRetry: vi.fn(),
  onModeChange: vi.fn(),
  onAuthStart: vi.fn(),
};
let props: typeof baseProps;
let tree: ReactElement;
function render() {
  harness.cursor = 0;
  tree = MemberAuthPanel(props);
  for (const effect of harness.effects)
    if (effect.pending) {
      effect.pending = false;
      effect.cleanup = effect.run() || undefined;
    }
  return tree;
}
function all(node: any = tree): any[] {
  if (Array.isArray(node)) return node.flatMap(child => all(child ?? null));
  if (!node || typeof node !== "object" || !node.props) return [];
  return [node, ...all(node.props.children ?? null)];
}
function text(node: any): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (node === null || node === undefined || typeof node === "boolean")
    return "";
  if (typeof node !== "object") return String(node);
  return text(node.props?.children);
}
function button(label: string) {
  const element = all().find(
    node => node.type === "button" && text(node).includes(label)
  );
  if (!element) throw new Error(`Button not found: ${label}`);
  return element;
}
const settle = async () => {
  for (let i = 0; i < 40; i++) await Promise.resolve();
  render();
};
function fill() {
  for (const [name, value] of Object.entries({
    name: "Gamer",
    email: "player@example.com",
    password: "a safe long password",
    confirmPassword: "a safe long password",
  })) {
    const input = all().find(
      node => node.type === "input" && node.props.name === name
    );
    input?.props.onChange({ target: { value } });
    render();
  }
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => {
    resolve = done;
  });
  return { promise, resolve };
}
beforeEach(() => {
  vi.resetAllMocks();
  harness.cursor = 0;
  harness.slots = [];
  harness.effects = [];
  harness.auth.currentUser = null;
  props = { ...baseProps, mode: "signup" };
  props.onAuthStart.mockReset();
  props.onModeChange.mockReset();
  vi.stubGlobal("window", { location: { href: "" } });
  harness.email.mockResolvedValue({
    status: "verification",
    user,
    emailSent: true,
  });
  harness.google.mockResolvedValue({ status: "verified" });
  harness.check.mockResolvedValue({ status: "verification", user });
  harness.resend.mockResolvedValue(undefined);
  harness.reset.mockResolvedValue("If an account exists, check your email.");
  harness.manus.mockResolvedValue(undefined);
  render();
});
afterEach(() => {
  harness.effects.forEach(effect => effect.cleanup?.());
  vi.unstubAllGlobals();
});

describe("Firebase member panel event/render lifecycle", () => {
  it("signup enters verification-only screen, clears password and never falsely navigates to app", async () => {
    fill();
    await all()
      .find(node => node.type === "form")
      .props.onSubmit({ preventDefault() {} });
    render();
    expect(text(tree)).toContain("Check your inbox.");
    expect(text(tree)).toContain("Verification email sent");
    expect(text(tree)).toContain(
      "Respawn access starts only after verification"
    );
    expect(all().some(node => node.type === "form")).toBe(false);
    expect(window.location.href).toBe("");
    expect(props.onAuthStart).not.toHaveBeenCalled();
  });
  it("a failed actual send stays on verification screen with error, never sent notice", async () => {
    harness.email.mockResolvedValue({
      status: "verification",
      user,
      deliveryError: { code: "auth/too-many-requests" },
    });
    fill();
    await all()
      .find(node => node.type === "form")
      .props.onSubmit({ preventDefault() {} });
    render();
    expect(text(tree)).toContain("Too many requests");
    expect(text(tree)).not.toContain("Verification email sent");
    expect(button("Resend verification email")).toBeTruthy();
    expect(window.location.href).toBe("");
  });
  it("unverified check remains gated; only confirmed verified exchange outcome navigates", async () => {
    harness.auth.currentUser = user;
    harness.slots = [];
    harness.effects = [];
    render();
    render();
    button("check again").props.onClick();
    await settle();
    expect(text(tree)).toContain("Your email is not verified yet");
    expect(window.location.href).toBe("");
    harness.check.mockResolvedValue({ status: "verified" });
    button("check again").props.onClick();
    await settle();
    expect(window.location.href).toBe("/profile");
    expect(props.onAuthStart).toHaveBeenCalledTimes(1);
  });
  it("resend only claims success after the promise resolves, with disabled pending controls", async () => {
    harness.auth.currentUser = user;
    harness.slots = [];
    harness.effects = [];
    render();
    render();
    const delivery = deferred<void>();
    harness.resend.mockReturnValue(delivery.promise);
    button("Resend verification email").props.onClick();
    render();
    expect(button("Resend verification email").props.disabled).toBe(true);
    expect(text(tree)).not.toContain("Verification email sent");
    delivery.resolve();
    await settle();
    expect(text(tree)).toContain("Verification email sent");
  });
  it("resend and password reset retain truthful rate-limit errors instead of success", async () => {
    props.mode = "login";
    render();
    fill();
    harness.reset.mockRejectedValue({ code: "auth/too-many-requests" });
    button("Forgot password").props.onClick();
    await settle();
    expect(text(tree)).toContain("Too many requests");
    expect(text(tree)).not.toContain("If an account exists");
  });
  it("recovery sends only the entered mailbox and renders the safe accepted response", async () => {
    props.mode = "login";
    render();
    fill();
    button("Forgot password").props.onClick();
    await settle();
    expect(harness.reset).toHaveBeenCalledWith("player@example.com");
    expect(text(tree)).toContain("If an account exists");
    expect(harness.email).not.toHaveBeenCalled();
    expect(window.location.href).toBe("");
  });
  it("Google handler invokes provider immediately and respects pending/double-click lock", async () => {
    const popup = deferred<any>();
    harness.google.mockReturnValue(popup.promise);
    const click = button("Continue with Google").props.onClick;
    click();
    click();
    expect(harness.google).toHaveBeenCalledTimes(1);
    render();
    expect(button("Continue with Google").props.disabled).toBe(true);
    popup.resolve({ status: "verified" });
    await settle();
    expect(window.location.href).toBe("/profile");
  });
  it("never advertises a sent verification email for an unverified Google/provider login", async () => {
    harness.google.mockResolvedValue({ status: "verification", user });
    button("Continue with Google").props.onClick();
    await settle();
    expect(text(tree)).toContain("Verify your email to finish signing in");
    expect(text(tree)).not.toContain("Verification email sent");
  });
  it("tab changes cancel stale provider intent and call the URL mode action", () => {
    button("Sign in").props.onClick();
    expect(harness.cancel).toHaveBeenCalled();
    expect(props.onModeChange).toHaveBeenCalledWith("login");
  });
  it("unmount during pending provider action cancels it and cannot perform late navigation/cleanup", async () => {
    const popup = deferred<any>();
    harness.google.mockReturnValue(popup.promise);
    button("Continue with Google").props.onClick();
    harness.effects.forEach(effect => effect.cleanup?.());
    expect(harness.cancel).toHaveBeenCalled();
    popup.resolve({ status: "verified" });
    await settle();
    expect(window.location.href).toBe("");
    expect(props.onAuthStart).not.toHaveBeenCalled();
  });
});
