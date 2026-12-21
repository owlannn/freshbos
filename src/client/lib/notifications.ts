import { apiSend } from "./api";
import { formatDate } from "./format";

export type NotificationItem = {
  id: string;
  title: string;
  message: string;
  createdAt: string;
  to: string;
  read: boolean;
  /** A follow-up on the item: "Follow-up", "Send a thank you" (#570). */
  action: { label: string; to: string } | null;
};

export type NotificationsResponse = {
  seenAt?: string;
  unreadCount?: number;
  unseenCount?: number;
  hasMore?: boolean;
  nextOffset?: number | null;
  data?: Array<Record<string, unknown>>;
  notifications?: Array<Record<string, unknown>>;
};

export type SetNotificationReadResponse = {
  ok: true;
  id: string;
  read: boolean;
  unreadCount: number;
  unseenCount: number;
};

export function relativeTime(iso: string): string {
  if (!iso) return "";
  const t = new Date(
    iso.includes("T") || iso.includes(" ") ? iso.replace(" ", "T") : iso,
  ).getTime();
  if (Number.isNaN(t)) return "";
  const diffSec = Math.round((t - Date.now()) / 1000);
  const abs = Math.abs(diffSec);
  const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
  if (abs < 60) return rtf.format(diffSec, "second");
  if (abs < 3600) return rtf.format(Math.round(diffSec / 60), "minute");
  if (abs < 86400) return rtf.format(Math.round(diffSec / 3600), "hour");
  if (abs < 86400 * 30) return rtf.format(Math.round(diffSec / 86400), "day");
  return formatDate(new Date(t).toISOString());
}

/** Only allow in-app links from notification payloads. */
export function safeInternalPath(value: unknown): string {
  const s = typeof value === "string" ? value : "";
  return s.startsWith("/") && !s.startsWith("//") ? s : "/";
}

/** Splits an internal notification link like "/invoices/inv-1?email=thanks" for TanStack navigate. */
export function splitInternalLink(to: string): {
  path: string;
  search: Record<string, string>;
} {
  const [path, query] = safeInternalPath(to).split("?");
  return {
    path,
    search: query ? Object.fromEntries(new URLSearchParams(query)) : {},
  };
}

export function toNotification(raw: Record<string, unknown>, idx: number): NotificationItem {
  return {
    id: String(raw.id ?? `notif-${idx}`),
    title: String(raw.title ?? ""),
    message: String(raw.message ?? raw.text ?? ""),
    createdAt: String(raw.createdAt ?? raw.date ?? ""),
    to: safeInternalPath(raw.linkUrl ?? raw.to ?? raw.href),
    read: raw.read === true,
    action:
      raw.action && typeof raw.action === "object"
        ? {
            label: String((raw.action as Record<string, unknown>).label ?? ""),
            to: safeInternalPath((raw.action as Record<string, unknown>).linkUrl),
          }
        : null,
  };
}

export function setNotificationReadState(
  id: string,
  read: boolean,
): Promise<SetNotificationReadResponse> {
  return apiSend<SetNotificationReadResponse>(
    `/api/notifications/${encodeURIComponent(id)}`,
    "PATCH",
    { read },
  );
}

export function markNotificationsReadApi(body: {
  ids?: string[];
  all?: boolean;
}): Promise<{ ok: true; unreadCount: number }> {
  return apiSend("/api/notifications/mark-read", "POST", body);
}
