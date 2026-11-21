import { z } from "zod";
import {
  MEMBER_AUTH_LIMITS,
  type MemberAuthOptions,
} from "@shared/member-auth-types";
export type { MemberAuthOptions } from "@shared/member-auth-types";

export type MemberAuthMode = "login" | "signup";
export type MemberAuthDraft = {
  name: string;
  email: string;
  password: string;
  confirmPassword: string;
};
export type MemberAuthField = keyof MemberAuthDraft;
export type MemberAuthErrors = Partial<Record<MemberAuthField, string>>;

export function normalizeMemberEmail(email: string) {
  return email.trim().toLowerCase();
}
export function validateMemberEmail(email: string) {
  const normalized = normalizeMemberEmail(email);
  return (
    normalized.length <= MEMBER_AUTH_LIMITS.emailCharacters &&
    z.string().email().safeParse(normalized).success
  );
}
export function validateMemberAuth(
  mode: MemberAuthMode,
  draft: MemberAuthDraft
): MemberAuthErrors {
  const errors: MemberAuthErrors = {};
  const name = draft.name.trim();
  if (
    mode === "signup" &&
    (!name ||
      Array.from(name).length > MEMBER_AUTH_LIMITS.nameCharacters ||
      /[<>\u0000-\u001f\u007f]/u.test(name))
  ) {
    errors.name = "Use a plain-text display name of 1–60 characters.";
  }
  if (!validateMemberEmail(draft.email))
    errors.email = "Enter a valid email address (up to 254 characters).";
  const length = Array.from(draft.password).length;
  if (
    length < MEMBER_AUTH_LIMITS.passwordMinCharacters ||
    length > MEMBER_AUTH_LIMITS.passwordMaxCharacters ||
    new TextEncoder().encode(draft.password).length >
      MEMBER_AUTH_LIMITS.passwordMaxBytes
  ) {
    errors.password = "Use a password of 12–128 characters.";
  }
  if (mode === "signup" && draft.confirmPassword !== draft.password)
    errors.confirmPassword = "Your passwords do not match.";
  return errors;
}

// These application requests never accept a password. Credentials go only to Firebase Auth.
export async function authRequest(
  path: "/options" | "/csrf" | "/firebase/session" | "/logout",
  init: RequestInit = {}
) {
  const response = await fetch(`/api/auth${path}`, {
    ...init,
    credentials: "same-origin",
    cache: "no-store",
  });
  const value: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      value &&
      typeof value === "object" &&
      "error" in value &&
      typeof value.error === "string"
        ? value.error
        : `Account request failed (${response.status}). Please try again.`;
    throw new Error(message);
  }
  return value;
}

export async function getMemberAuthOptions(
  signal?: AbortSignal
): Promise<MemberAuthOptions> {
  const value = await authRequest("/options", { signal });
  if (
    !value ||
    typeof value !== "object" ||
    !("provider" in value) ||
    value.provider !== "firebase"
  ) {
    throw new Error("Account options could not be loaded. Please try again.");
  }
  const flags = [
    "emailAvailable",
    "googleAvailable",
    "manusAvailable",
    "emailVerificationAvailable",
    "passwordResetAvailable",
  ] as const;
  for (const flag of flags) {
    if (
      !(flag in value) ||
      typeof value[flag as keyof typeof value] !== "boolean"
    )
      throw new Error("Account options could not be loaded. Please try again.");
  }
  if (!("firebase" in value))
    throw new Error("Account options could not be loaded. Please try again.");
  const config = value.firebase;
  if (
    config !== null &&
    (!config ||
      typeof config !== "object" ||
      !["apiKey", "authDomain", "projectId", "appId"].every(
        key =>
          key in config &&
          typeof config[key as keyof typeof config] === "string" &&
          config[key as keyof typeof config]
      ))
  ) {
    throw new Error("Account options could not be loaded. Please try again.");
  }
  // Missing setup is a valid disabled state, not an invented email fallback.
  const record = value as Record<string, unknown>;
  if (
    config === null &&
    (record.emailAvailable ||
      record.googleAvailable ||
      record.emailVerificationAvailable ||
      record.passwordResetAvailable)
  ) {
    throw new Error("Account options could not be loaded. Please try again.");
  }
  return value as unknown as MemberAuthOptions;
}

export async function getMemberCsrf(signal?: AbortSignal): Promise<string> {
  const csrf = await authRequest("/csrf", { signal });
  if (
    !csrf ||
    typeof csrf !== "object" ||
    !("csrfToken" in csrf) ||
    typeof csrf.csrfToken !== "string" ||
    !csrf.csrfToken
  ) {
    throw new Error(
      "A secure form session could not be started. Please reload and try again."
    );
  }
  return csrf.csrfToken;
}
