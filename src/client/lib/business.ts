// Client access to the configured business profile (currency, locale, timezone, identity).
import { useQuery } from "@tanstack/react-query";
import { EMPTY_BUSINESS_PROFILE, todayISO } from "../../shared/business";
import type { BusinessProfile } from "../../shared/business";
import { ensureOk } from "./api";
import { setFormatDefaults } from "./format";

/** Throws when the server refuses or fails: neutral defaults kept as the answer would store wrong dates. */
export async function fetchBusinessProfile(): Promise<BusinessProfile> {
  const res = await ensureOk(await fetch("/api/business-profile", { credentials: "same-origin" }));
  const data = (await res.json()) as Partial<BusinessProfile> & { data?: Partial<BusinessProfile> };
  const p = { ...EMPTY_BUSINESS_PROFILE, ...(data.data ?? data) } as BusinessProfile;
  setFormatDefaults({ currency: p.currency, locale: p.locale, dateFormat: p.dateFormat });
  return p;
}

/**
 * The configured business profile. Falls back to neutral defaults (never real data) while loading,
 * and when it couldn't be loaded (`error`). A failed refresh keeps the profile already loaded.
 */
export function useBusinessProfile(): BusinessProfile & {
  isLoading: boolean;
  error: Error | null;
  retry: () => void;
} {
  const q = useQuery({
    queryKey: ["business-profile"],
    queryFn: fetchBusinessProfile,
    staleTime: 60_000,
  });
  return {
    ...(q.data ?? EMPTY_BUSINESS_PROFILE),
    isLoading: q.isPending,
    error: q.data ? null : q.error,
    retry: () => void q.refetch(),
  };
}

/** Today's date (YYYY-MM-DD) in the business timezone. */
export function useToday(): string {
  const { timezone } = useBusinessProfile();
  return todayISO(timezone);
}
