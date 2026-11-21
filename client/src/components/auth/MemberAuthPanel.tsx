import React, { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ArrowRight,
  Eye,
  EyeOff,
  Gamepad2,
  LoaderCircle,
  ShieldCheck,
} from "lucide-react";
import { startManusLogin } from "@/const";
import {
  validateMemberAuth,
  type MemberAuthDraft,
  type MemberAuthErrors,
  type MemberAuthMode,
  type MemberAuthOptions,
} from "./member-auth-client";
import {
  submitFirebaseEmail,
  submitFirebaseGoogle,
  checkFirebaseVerification,
  resendFirebaseVerification,
  resetFirebasePassword,
  type FirebaseAuthOutcome,
} from "./firebase-auth-client";
import {
  cancelFirebaseAction,
  firebaseErrorMessage,
  requireFirebaseAuth,
} from "./firebase-session";
import type { User } from "firebase/auth";
import "./member-auth.css";

export const GOOGLE_AUTH_ERROR =
  "Google sign-in could not be completed. Try again in a regular browser, allow popups, or use your Respawn email and password.";
type Props = {
  mode: MemberAuthMode;
  options: MemberAuthOptions | null;
  optionsLoading?: boolean;
  optionsError?: string;
  providerError?: boolean;
  onModeChange: (mode: MemberAuthMode) => void;
  onRetry: () => void;
  onAuthStart?: () => void;
};
export default function MemberAuthPanel({
  mode,
  options,
  optionsLoading = false,
  optionsError,
  providerError,
  onModeChange,
  onRetry,
  onAuthStart = () => {},
}: Props) {
  const [draft, setDraft] = useState<MemberAuthDraft>({
    name: "",
    email: "",
    password: "",
    confirmPassword: "",
  });
  const [visible, setVisible] = useState(false);
  const [errors, setErrors] = useState<MemberAuthErrors>({});
  const [error, setError] = useState(providerError ? GOOGLE_AUTH_ERROR : "");
  const [pending, setPending] = useState(false);
  const [verification, setVerification] = useState<User | null>(null);
  const [notice, setNotice] = useState("");
  const locked = useRef(false);
  const mounted = useRef(true);
  const formRef = useRef<HTMLFormElement>(null);
  const errorRef = useRef<HTMLDivElement>(null);
  const signup = mode === "signup";
  const emailEnabled = options?.emailAvailable === true;
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (locked.current) cancelFirebaseAction();
    };
  }, []);
  useEffect(() => {
    // Restore only the verification UI, never enroll an unverified SDK account.
    try {
      const user = requireFirebaseAuth().currentUser;
      if (user && !user.emailVerified) setVerification(user);
    } catch {}
  }, [options?.firebase]);
  useEffect(() => {
    if (error) errorRef.current?.focus();
  }, [error]);
  function update(field: keyof MemberAuthDraft, value: string) {
    setDraft(current => ({ ...current, [field]: value }));
    setErrors(current => ({ ...current, [field]: undefined }));
    setError("");
    setNotice("");
  }
  function outcome(result: FirebaseAuthOutcome) {
    if (!mounted.current) return;
    setDraft(current => ({ ...current, password: "", confirmPassword: "" }));
    if (result.status === "verified") {
      onAuthStart();
      window.location.href = "/profile";
    } else {
      setVerification(result.user);
      if (result.deliveryError)
        setError(firebaseErrorMessage(result.deliveryError));
      else
        setNotice(
          result.emailSent
            ? "Verification email sent. Check your inbox and spam folder."
            : "Verify your email to finish signing in."
        );
    }
  }
  async function perform(operation: () => Promise<void>) {
    if (locked.current) return;
    locked.current = true;
    setPending(true);
    setError("");
    setNotice("");
    try {
      await operation();
    } catch (failure) {
      if (
        mounted.current &&
        !(failure instanceof DOMException && failure.name === "AbortError")
      )
        setError(firebaseErrorMessage(failure));
    } finally {
      if (mounted.current) {
        locked.current = false;
        setPending(false);
      }
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked.current || !emailEnabled) return;
    const nextErrors = validateMemberAuth(mode, draft);
    setErrors(nextErrors);
    setError("");
    const firstInvalid = Object.keys(nextErrors)[0];
    if (firstInvalid) {
      formRef.current
        ?.querySelector<HTMLInputElement>(`[name="${firstInvalid}"]`)
        ?.focus();
      return;
    }
    await perform(async () => {
      outcome(await submitFirebaseEmail(mode, draft));
    });
  }
  function provider(kind: "google" | "manus") {
    if (
      locked.current ||
      (kind === "google" && !options?.googleAvailable) ||
      (kind === "manus" && !options?.manusAvailable)
    )
      return;
    // perform invokes its callback synchronously: popup retains user activation.
    void perform(async () => {
      if (kind === "google") outcome(await submitFirebaseGoogle());
      else await startManusLogin();
    });
  }
  function checkVerification() {
    if (!verification) return;
    void perform(async () => {
      const result = await checkFirebaseVerification(verification);
      if (!mounted.current) return;
      if (result.status === "verified") outcome(result);
      else
        setNotice(
          "Your email is not verified yet. Open the link in your verification email, then check again."
        );
    });
  }
  function resendVerification() {
    if (!verification) return;
    void perform(async () => {
      await resendFirebaseVerification(verification);
      if (mounted.current)
        setNotice("Verification email sent. Check your inbox and spam folder.");
    });
  }
  function resetPassword() {
    void perform(async () => {
      const message = await resetFirebasePassword(draft.email);
      if (mounted.current) setNotice(message);
    });
  }
  function changeMode(next: MemberAuthMode) {
    cancelFirebaseAction();
    onModeChange(next);
  }
  return (
    <main className="member-auth-page">
      <header className="member-auth-header">
        <a
          href="/"
          className="brand member-auth-brand"
          aria-label="Respawn Lounge home"
        >
          <img src="/brand/logo.svg" alt="" />
          <div>
            <span>
              respawn<span className="brand-dot">.</span>
            </span>
            <small>LOUNGE</small>
          </div>
        </a>
        <a href="/" className="member-auth-explore">
          Explore the Lounge <ArrowRight size={16} aria-hidden="true" />
        </a>
      </header>
      <div className="member-auth-layout">
        <section
          className="member-auth-intro"
          aria-labelledby="member-auth-intro-title"
        >
          <span className="eyebrow">
            <Gamepad2 size={17} aria-hidden="true" /> YOUR NEXT RESPAWN
          </span>
          <h1 id="member-auth-intro-title">
            Your world.
            <br />
            Your people.
            <br />
            <span>Your account.</span>
          </h1>
          <p>
            A social home for gamers, creators and streamers. Bring your
            personality. Keep your moments. Find your crew.
          </p>
          <div className="member-auth-promise">
            <ShieldCheck size={21} aria-hidden="true" />
            <div>
              <strong>No Manus account needed.</strong>
              <span>Join free with Google or any valid email address.</span>
            </div>
          </div>
        </section>
        <section
          className="member-auth-card"
          aria-labelledby="member-auth-title"
        >
          <div className="member-auth-tabs" aria-label="Account action">
            <button
              type="button"
              aria-pressed={signup}
              disabled={pending}
              onClick={() => changeMode("signup")}
            >
              Create account
            </button>
            <button
              type="button"
              aria-pressed={!signup}
              disabled={pending}
              onClick={() => changeMode("login")}
            >
              Sign in
            </button>
          </div>
          <h2 id="member-auth-title">
            {verification
              ? "Check your inbox."
              : signup
                ? "Make this space yours."
                : "Good to have you back."}
          </h2>
          <p className="member-auth-subtitle">
            {verification
              ? "One more step: verify your email to join the Lounge."
              : signup
                ? "Create your free Respawn account."
                : "Sign in to your Respawn account."}
          </p>
          <div
            ref={errorRef}
            className={error ? "member-auth-error" : "member-auth-sr-only"}
            role="alert"
            aria-live="assertive"
            aria-atomic="true"
            tabIndex={-1}
          >
            {error}
          </div>
          <div
            className={notice ? "member-auth-status" : "member-auth-sr-only"}
            role="status"
            aria-live="polite"
          >
            {notice}
          </div>
          {verification ? (
            <div className="member-auth-verification" aria-busy={pending}>
              <p>
                A Firebase account exists for{" "}
                <strong>{verification.email}</strong>, but Respawn access starts
                only after verification. Open the link in your email, then come
                back here.
              </p>
              <button
                type="button"
                className="member-auth-submit"
                disabled={pending}
                onClick={checkVerification}
              >
                {pending
                  ? "Checking account…"
                  : "I’ve verified my email — check again"}
              </button>
              <button
                type="button"
                className="member-auth-provider"
                disabled={pending || !options?.emailVerificationAvailable}
                onClick={resendVerification}
              >
                Resend verification email
              </button>
              <button
                type="button"
                className="text-btn"
                disabled={pending}
                onClick={() => {
                  cancelFirebaseAction();
                  setVerification(null);
                  setNotice("");
                  setError("");
                }}
              >
                Use another sign-in method
              </button>
            </div>
          ) : (
            <>
              <button
                type="button"
                className="member-auth-provider"
                disabled={pending || !options?.googleAvailable}
                onClick={() => provider("google")}
                aria-describedby="member-auth-google-note"
              >
                <span className="member-auth-google-mark" aria-hidden="true">
                  G
                </span>
                {optionsLoading
                  ? "Checking Google availability…"
                  : options?.googleAvailable
                    ? "Continue with Google"
                    : optionsError
                      ? "Google availability unknown"
                      : "Google — owner setup needed"}
              </button>
              <p className="member-auth-note" id="member-auth-google-note">
                {options?.googleAvailable
                  ? "Google verifies your identity in its own sign-in popup. Never enter your Google password here."
                  : optionsLoading
                    ? "Checking which sign-in methods are connected."
                    : optionsError
                      ? "Google availability could not be checked. Retry below."
                      : "Google sign-in is not connected yet. The Lounge owner needs to finish account setup."}
              </p>
              <div className="member-auth-divider">
                <span>or use any email</span>
              </div>
              {optionsLoading && (
                <p className="member-auth-note" role="status">
                  Loading secure account options…
                </p>
              )}
              {!optionsLoading && !optionsError && !emailEnabled && (
                <p className="member-auth-options-error" role="status">
                  Email sign-in, verification and password reset need owner
                  setup. You can still explore public spaces.
                </p>
              )}
              <form
                ref={formRef}
                onSubmit={submit}
                noValidate
                aria-busy={pending}
                aria-labelledby="member-auth-title"
              >
                <fieldset disabled={pending || !emailEnabled}>
                  {signup && (
                    <div className="member-auth-field">
                      <label htmlFor="member-auth-name">Display name</label>
                      <input
                        id="member-auth-name"
                        name="name"
                        type="text"
                        autoComplete="nickname"
                        value={draft.name}
                        maxLength={120}
                        required
                        onChange={event => update("name", event.target.value)}
                        aria-invalid={!!errors.name}
                        aria-describedby={
                          errors.name ? "member-auth-name-error" : undefined
                        }
                      />
                      {errors.name && (
                        <p
                          id="member-auth-name-error"
                          className="member-auth-field-error"
                          role="status"
                        >
                          {errors.name}
                        </p>
                      )}
                    </div>
                  )}
                  <div className="member-auth-field">
                    <label htmlFor="member-auth-email">Email address</label>
                    <input
                      id="member-auth-email"
                      name="email"
                      type="email"
                      inputMode="email"
                      autoComplete="email"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={draft.email}
                      maxLength={254}
                      required
                      onChange={event => update("email", event.target.value)}
                      aria-invalid={!!errors.email}
                      aria-describedby={`member-auth-email-note${errors.email ? " member-auth-email-error" : ""}`}
                    />
                    <p id="member-auth-email-note" className="member-auth-note">
                      Gmail, Outlook, Yahoo, or any valid email. This is
                      separate from Google sign-in.
                    </p>
                    {errors.email && (
                      <p
                        id="member-auth-email-error"
                        className="member-auth-field-error"
                        role="status"
                      >
                        {errors.email}
                      </p>
                    )}
                  </div>
                  <div className="member-auth-field">
                    <label htmlFor="member-auth-password">
                      {signup
                        ? "Create a Respawn password"
                        : "Respawn password"}
                    </label>
                    <div className="member-auth-password">
                      <input
                        id="member-auth-password"
                        name="password"
                        type={visible ? "text" : "password"}
                        autoComplete={
                          signup ? "new-password" : "current-password"
                        }
                        value={draft.password}
                        minLength={12}
                        maxLength={256}
                        required
                        onChange={event =>
                          update("password", event.target.value)
                        }
                        aria-invalid={!!errors.password}
                        aria-describedby={`member-auth-password-note${errors.password ? " member-auth-password-error" : ""}`}
                      />
                      <button
                        type="button"
                        aria-label={visible ? "Hide password" : "Show password"}
                        aria-pressed={visible}
                        onClick={() => setVisible(current => !current)}
                      >
                        {visible ? (
                          <EyeOff size={19} aria-hidden="true" />
                        ) : (
                          <Eye size={19} aria-hidden="true" />
                        )}
                      </button>
                    </div>
                    <p
                      id="member-auth-password-note"
                      className="member-auth-note"
                    >
                      12–128 characters. Use a unique password or a long
                      passphrase, not your email account password.
                    </p>
                    {errors.password && (
                      <p
                        id="member-auth-password-error"
                        className="member-auth-field-error"
                        role="status"
                      >
                        {errors.password}
                      </p>
                    )}
                  </div>
                  {signup && (
                    <div className="member-auth-field">
                      <label htmlFor="member-auth-confirm">
                        Confirm Respawn password
                      </label>
                      <input
                        id="member-auth-confirm"
                        name="confirmPassword"
                        type={visible ? "text" : "password"}
                        autoComplete="new-password"
                        value={draft.confirmPassword}
                        minLength={12}
                        maxLength={256}
                        required
                        onChange={event =>
                          update("confirmPassword", event.target.value)
                        }
                        aria-invalid={!!errors.confirmPassword}
                        aria-describedby={
                          errors.confirmPassword
                            ? "member-auth-confirm-error"
                            : undefined
                        }
                      />
                      {errors.confirmPassword && (
                        <p
                          id="member-auth-confirm-error"
                          className="member-auth-field-error"
                          role="status"
                        >
                          {errors.confirmPassword}
                        </p>
                      )}
                    </div>
                  )}
                  <button
                    className="member-auth-submit"
                    type="submit"
                    disabled={pending || !emailEnabled}
                  >
                    {pending ? (
                      <LoaderCircle
                        className="spin"
                        size={18}
                        aria-hidden="true"
                      />
                    ) : (
                      <ArrowRight size={18} aria-hidden="true" />
                    )}
                    {pending
                      ? signup
                        ? "Creating your account…"
                        : "Signing in…"
                      : signup
                        ? "Create account"
                        : "Sign in"}
                  </button>
                </fieldset>
                {!signup && options?.passwordResetAvailable && (
                  <button
                    type="button"
                    className="member-auth-reset text-btn"
                    disabled={pending}
                    onClick={resetPassword}
                  >
                    Forgot password? Send a reset email
                  </button>
                )}
                <div
                  className="member-auth-progress member-auth-sr-only"
                  role="status"
                  aria-live="polite"
                >
                  {pending ? "Account request in progress. Please wait." : ""}
                </div>
              </form>
            </>
          )}
          {optionsError && (
            <div className="member-auth-options-error" role="status">
              <p>{optionsError}</p>
              <button
                type="button"
                className="text-btn"
                onClick={onRetry}
                disabled={pending || optionsLoading}
              >
                Retry account options
              </button>
            </div>
          )}
          <p className="member-auth-disclosure">
            Email signup requires a verification link before you can join.
            Verification and password-reset emails are sent by the connected
            account service when available. Accounts are not automatically
            linked by email.
          </p>
          {options?.manusAvailable && (
            <div className="member-auth-legacy">
              <span>Already joined using Manus?</span>
              <button
                type="button"
                onClick={() => provider("manus")}
                disabled={pending}
              >
                Existing Manus account{" "}
                <ArrowRight size={14} aria-hidden="true" />
              </button>
            </div>
          )}
        </section>
      </div>
    </main>
  );
}
