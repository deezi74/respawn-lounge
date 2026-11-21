import {
  MANUAL_AUTH_EVENT,
  clearLegacyManusSession,
  startLogin,
} from "@/const";
import { trpc } from "@/lib/trpc";
import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  logoutMemberSessions,
  subscribeFirebaseSession,
  getFirebaseSessionState,
  getFirebaseServerState,
} from "@/components/auth/firebase-session";

type UseAuthOptions = {
  redirectOnUnauthenticated?: boolean;
  redirectPath?: string;
};
export function useAuth(options?: UseAuthOptions) {
  const { redirectOnUnauthenticated = false, redirectPath } = options ?? {};
  const utils = trpc.useUtils();
  const queryClient = useQueryClient();
  const session = useSyncExternalStore(
    subscribeFirebaseSession,
    getFirebaseSessionState,
    getFirebaseServerState
  );
  const meQuery = trpc.auth.me.useQuery(undefined, {
    retry: false,
    refetchOnWindowFocus: false,
  });
  useEffect(() => {
    function clearPrivateQueries() {
      void queryClient.cancelQueries({ queryKey: ["app"] });
      queryClient.removeQueries({ queryKey: ["app"] });
    }
    window.addEventListener(MANUAL_AUTH_EVENT, clearPrivateQueries);
    return () =>
      window.removeEventListener(MANUAL_AUTH_EVENT, clearPrivateQueries);
  }, [queryClient]);
  const logoutMutation = trpc.auth.logout.useMutation();
  const logout = useCallback(async () => {
    // Provider sign-out, native revocation, then legacy logout are all awaited.
    // Never show successful logout or discard real identity when revocation fails.
    await logoutMemberSessions(() => logoutMutation.mutateAsync());
    clearLegacyManusSession();
    await queryClient.cancelQueries({ queryKey: ["app"] });
    queryClient.removeQueries({ queryKey: ["app"] });
    utils.auth.me.setData(undefined, null);
    await utils.auth.me.invalidate();
  }, [logoutMutation, utils, queryClient]);
  const state = useMemo(
    () => ({
      user: meQuery.data ?? null,
      loading:
        meQuery.isLoading ||
        logoutMutation.isPending ||
        session.loggingOut ||
        session.restoring,
      error:
        meQuery.error ??
        logoutMutation.error ??
        (session.error ? new Error(session.error) : null),
      isAuthenticated: Boolean(meQuery.data),
    }),
    [
      meQuery.data,
      meQuery.error,
      meQuery.isLoading,
      logoutMutation.error,
      logoutMutation.isPending,
      session,
    ]
  );
  useEffect(() => {
    if (
      !redirectOnUnauthenticated ||
      state.loading ||
      state.user ||
      typeof window === "undefined"
    )
      return;
    if (redirectPath && window.location.pathname === redirectPath) return;
    if (!redirectPath && window.location.pathname === "/auth") return;
    if (redirectPath) window.location.href = redirectPath;
    else startLogin();
  }, [redirectOnUnauthenticated, redirectPath, state.loading, state.user]);
  return { ...state, refresh: () => meQuery.refetch(), logout };
}
