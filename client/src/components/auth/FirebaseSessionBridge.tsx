import { useEffect, useState, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { trpc } from "@/lib/trpc";
import { getMemberAuthOptions } from "./member-auth-client";
import {
  connectFirebaseBridge,
  getFirebaseSessionState,
  getFirebaseServerState,
  subscribeFirebaseSession,
  restoreFirebaseSession,
  firebaseErrorMessage,
} from "./firebase-session";
export default function FirebaseSessionBridge() {
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const [setupError, setSetupError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const session = useSyncExternalStore(
    subscribeFirebaseSession,
    getFirebaseSessionState,
    getFirebaseServerState
  );
  useEffect(() => {
    const controller = new AbortController();
    let disconnect: (() => void) | undefined;
    setSetupError("");
    getMemberAuthOptions(controller.signal)
      .then(options => {
        if (controller.signal.aborted) return;
        disconnect = connectFirebaseBridge(options, {
          currentIdentity: () => utils.client.auth.me.query(),
          exchanged: async () => {
            await queryClient.cancelQueries({ queryKey: ["app"] });
            queryClient.removeQueries({ queryKey: ["app"] });
            await utils.auth.me.invalidate();
          },
        });
      })
      .catch(error => {
        if (!controller.signal.aborted)
          setSetupError(
            "The account service could not be checked. " +
              firebaseErrorMessage(error)
          );
      });
    return () => {
      controller.abort();
      disconnect?.();
    };
  }, [queryClient, utils, attempt]);
  const message = setupError || session.error;
  if (!message) return null;
  const canRetryRestore =
    !!setupError ||
    session.error.startsWith("Your Respawn session could not be restored.");
  return (
    <div className="member-auth-session-notice" role="alert">
      <span>{message}</span>
      {canRetryRestore && (
        <button
          type="button"
          disabled={session.restoring || session.loggingOut}
          onClick={() => {
            if (setupError) setAttempt(current => current + 1);
            else void restoreFirebaseSession(true);
          }}
        >
          Retry session
        </button>
      )}
      <a href="/auth?mode=login">Sign in</a>
    </div>
  );
}
