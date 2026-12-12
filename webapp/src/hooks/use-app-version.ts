import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { fetchAppVersion, parseAppVersion } from "@/lib/app-version";

export function useAppVersion() {
  const [current] = useState(() =>
    parseAppVersion(document.querySelector('meta[name="tele-bot-version"]')?.getAttribute("content")),
  );
  const [deferred, setDeferred] = useState<string>();
  const { data, refetch, isFetching, isError } = useQuery({
    queryKey: ["app-version"],
    queryFn: fetchAppVersion,
    enabled: Boolean(current),
    refetchInterval: 60_000,
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: "always",
    refetchOnReconnect: "always",
    retry: false,
  });

  useEffect(() => {
    if (!current) return;
    const resume = (event: PageTransitionEvent) => {
      if (event.persisted) void refetch();
    };
    window.addEventListener("pageshow", resume);
    return () => window.removeEventListener("pageshow", resume);
  }, [current, refetch]);

  useEffect(() => {
    if (!deferred) return;
    const timer = window.setTimeout(() => setDeferred(undefined), 30 * 60_000);
    return () => window.clearTimeout(timer);
  }, [deferred]);

  const update = current && data && data !== current ? data : undefined;
  return {
    current,
    update,
    showNotice: Boolean(update && update !== deferred),
    defer: () => setDeferred(update),
    check: () => void refetch({ cancelRefetch: false }),
    checking: isFetching,
    failed: isError,
  };
}

export type AppVersion = ReturnType<typeof useAppVersion>;
