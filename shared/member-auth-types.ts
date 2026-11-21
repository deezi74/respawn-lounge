export interface FirebaseWebConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
}

export interface MemberAuthOptions {
  provider: "firebase";
  firebase: FirebaseWebConfig | null;
  emailAvailable: boolean;
  googleAvailable: boolean;
  manusAvailable: boolean;
  emailVerificationAvailable: boolean;
  passwordResetAvailable: boolean;
}

/** Passwords belong exclusively to the Firebase browser SDK, never the app API. */
export interface MemberFirebaseSessionInput {
  idToken: string;
}
export interface MemberAuthSuccess {
  ok: true;
  expiresAt?: number;
}
export interface MemberFirebaseSessionSuccess extends MemberAuthSuccess {
  expiresAt: number;
}
export interface MemberAuthError {
  error: string;
}
export interface MemberCsrfResponse {
  csrfToken: string;
}

// UI password bounds are local only; Firebase manages credentials and provider policy.
export const MEMBER_AUTH_LIMITS = {
  nameCharacters: 60,
  emailCharacters: 254,
  passwordMinCharacters: 12,
  passwordMaxCharacters: 128,
  passwordMaxBytes: 512,
  idTokenMaxBytes: 12 * 1024,
  requestMaxBytes: 16 * 1024,
} as const;
