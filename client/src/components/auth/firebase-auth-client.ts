import {
  createUserWithEmailAndPassword,
  signInWithEmailAndPassword,
  updateProfile,
  sendEmailVerification,
  reload,
  getIdToken,
  sendPasswordResetEmail,
  signInWithPopup,
  GoogleAuthProvider,
  type User,
} from "firebase/auth";
import {
  normalizeMemberEmail,
  validateMemberAuth,
  validateMemberEmail,
  type MemberAuthDraft,
  type MemberAuthMode,
} from "./member-auth-client";
import {
  requireFirebaseAuth,
  runFirebaseAction,
  assertFirebaseIntent,
  exchangeFirebaseSession,
  acceptFirebaseSession,
} from "./firebase-session";
export type FirebaseAuthOutcome =
  | { status: "verified" }
  | {
      status: "verification";
      user: User;
      emailSent?: boolean;
      deliveryError?: unknown;
    };
async function finishVerified(
  user: User,
  intent: Parameters<typeof assertFirebaseIntent>[0],
  forceRefresh = true
): Promise<FirebaseAuthOutcome> {
  assertFirebaseIntent(intent, user);
  if (!user.emailVerified) return { status: "verification", user };
  await exchangeFirebaseSession(user, intent, forceRefresh);
  assertFirebaseIntent(intent, user);
  acceptFirebaseSession(intent);
  return { status: "verified" };
}
export function submitFirebaseEmail(
  mode: MemberAuthMode,
  draft: MemberAuthDraft
): Promise<FirebaseAuthOutcome> {
  if (Object.keys(validateMemberAuth(mode, draft)).length)
    return Promise.reject(
      new Error("Check the account form before continuing.")
    );
  const auth = requireFirebaseAuth();
  return runFirebaseAction(async intent => {
    const email = normalizeMemberEmail(draft.email);
    const credential =
      mode === "signup"
        ? await createUserWithEmailAndPassword(auth, email, draft.password)
        : await signInWithEmailAndPassword(auth, email, draft.password);
    const user = credential.user;
    assertFirebaseIntent(intent, user);
    if (mode === "signup") {
      // Account creation succeeded even if profile/email delivery subsequently
      // fails. Keep the real provider account on the verification recovery screen.
      try {
        await updateProfile(user, { displayName: draft.name.trim() });
        assertFirebaseIntent(intent, user);
        await sendEmailVerification(user); // Firebase-hosted default action URL.
        assertFirebaseIntent(intent, user);
        return { status: "verification", user, emailSent: true };
      } catch (error) {
        assertFirebaseIntent(intent, user);
        return { status: "verification", user, deliveryError: error };
      }
    }
    return finishVerified(user, intent);
  });
}
export function submitFirebaseGoogle(): Promise<FirebaseAuthOutcome> {
  const auth = requireFirebaseAuth();
  return runFirebaseAction(async intent => {
    // Invoked before the first await in the user's click, never after async setup.
    const credential = await signInWithPopup(auth, new GoogleAuthProvider());
    assertFirebaseIntent(intent, credential.user);
    return finishVerified(credential.user, intent);
  });
}
export function checkFirebaseVerification(
  user: User
): Promise<FirebaseAuthOutcome> {
  return runFirebaseAction(async intent => {
    assertFirebaseIntent(intent, user);
    await reload(user);
    assertFirebaseIntent(intent, user);
    await getIdToken(user, true);
    assertFirebaseIntent(intent, user);
    // Never exchange an unverified ID token or enroll an unverified app member.
    if (!user.emailVerified) return { status: "verification", user };
    return finishVerified(user, intent, false);
  });
}
export function resendFirebaseVerification(user: User): Promise<void> {
  return runFirebaseAction(async intent => {
    assertFirebaseIntent(intent, user);
    await sendEmailVerification(user);
    assertFirebaseIntent(intent, user);
  });
}
export const PASSWORD_RESET_ACCEPTED =
  "If an account exists for this email, you’ll receive a password-reset email. Check your inbox and spam folder.";
export function resetFirebasePassword(email: string): Promise<string> {
  if (!validateMemberEmail(email))
    return Promise.reject(new Error("Enter a valid email address first."));
  const auth = requireFirebaseAuth();
  return runFirebaseAction(async intent => {
    await sendPasswordResetEmail(auth, normalizeMemberEmail(email)); // No invented return/verify route.
    assertFirebaseIntent(intent);
    return PASSWORD_RESET_ACCEPTED;
  });
}
