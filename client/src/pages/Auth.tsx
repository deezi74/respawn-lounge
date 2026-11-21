import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useSearch } from "wouter";
import { clearLegacyManusSession } from "@/const";
import { prepareFirebase } from "@/components/auth/firebase-session";
import MemberAuthPanel from "@/components/auth/MemberAuthPanel";
import {
  getMemberAuthOptions,
  type MemberAuthOptions,
} from "@/components/auth/member-auth-client";

export default function AuthPage() {
  const [, navigate] = useLocation();
  const search = useSearch();
  const params = new URLSearchParams(search);
  const mode = params.get("mode") === "signup" ? "signup" : "login";
  const providerError = params.get("error") === "google";
  const queryClient = useQueryClient();
  const [options, setOptions] = useState<MemberAuthOptions | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError("");
    getMemberAuthOptions(controller.signal)
      .then(value => {
        if (!controller.signal.aborted) {
          prepareFirebase(value);
          setOptions(value);
        }
      })
      .catch(failure => {
        if (!controller.signal.aborted) {
          setOptions(null);
          setError(
            failure instanceof Error
              ? failure.message
              : "Account options could not be loaded."
          );
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [attempt]);

  function clearAccountState() {
    clearLegacyManusSession();
    void queryClient.cancelQueries({ queryKey: ["app"] });
    queryClient.removeQueries({ queryKey: ["app"] });
  }

  return (
    <MemberAuthPanel
      key={`${mode}:${providerError}`}
      mode={mode}
      options={options}
      optionsLoading={loading}
      optionsError={error}
      providerError={providerError}
      onModeChange={next => navigate(`/auth?mode=${next}`)}
      onRetry={() => setAttempt(current => current + 1)}
      onAuthStart={clearAccountState}
    />
  );
}
