/**
 * Full notifications list (`/notifications`, #694): browse notifications from the last five months
 * with All / Unread filter tabs, Mark all as read, per-item Mark read / Mark unread toggle, and
 * Load more pagination.
 */
import { useMemo, useState } from "react";
import { useNavigate } from "@tanstack/react-router";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { CheckCheck } from "lucide-react";
import { apiGet, errorMessage } from "../lib/api";
import { formatDate } from "../lib/format";
import {
  markNotificationsReadApi,
  relativeTime,
  setNotificationReadState,
  splitInternalLink,
  toNotification,
} from "../lib/notifications";
import type { NotificationItem, NotificationsResponse } from "../lib/notifications";
import { FolderSubTabs } from "../components/kit";
import { useToast } from "../components/toast";
import { EmptyState, LoadError, Loading, PageHeader } from "../components/ui";

export type NotificationFilter = "all" | "unread";

const PAGE_SIZE = 25;

export function NotificationsListView({
  filter,
  onFilterChange,
  items,
  unreadCount,
  isLoading,
  isError,
  hasMore,
  isFetchingMore,
  markingAll,
  togglingIds,
  onRetry,
  onMarkAllRead,
  onOpen,
  onToggleRead,
  onLoadMore,
}: {
  filter: NotificationFilter;
  onFilterChange: (next: NotificationFilter) => void;
  items: NotificationItem[];
  unreadCount: number;
  isLoading: boolean;
  isError: boolean;
  hasMore: boolean;
  isFetchingMore: boolean;
  markingAll: boolean;
  togglingIds: Set<string>;
  onRetry: () => void;
  onMarkAllRead: () => void;
  onOpen: (n: NotificationItem) => void;
  onToggleRead: (n: NotificationItem) => void;
  onLoadMore: () => void;
}) {
  return (
    <div className="notif-page">
      <PageHeader
        title="Notifications"
        description="Activity from the last five months."
        actions={
          unreadCount > 0 ? (
            <button type="button" className="btn" disabled={markingAll} onClick={onMarkAllRead}>
              <CheckCheck size={15} aria-hidden="true" /> Mark all as read
            </button>
          ) : null
        }
      />

      <FolderSubTabs<NotificationFilter>
        value={filter}
        onChange={onFilterChange}
        tabs={[
          { value: "all", label: "All" },
          { value: "unread", label: "Unread", count: unreadCount },
        ]}
      />

      <div className="card notif-page-card">
        {isLoading ? (
          <Loading />
        ) : isError ? (
          <LoadError what="notifications" onRetry={onRetry} />
        ) : items.length === 0 ? (
          <EmptyState
            message={filter === "unread" ? "No unread notifications." : "You're all caught up."}
          />
        ) : (
          <>
            <ul className="notif-page-list" role="list">
              {items.map((n) => (
                <li key={n.id} className={`notif-page-row ${n.read ? "" : "unread"}`}>
                  <button type="button" className="notif-page-main" onClick={() => onOpen(n)}>
                    <span
                      className={`notif-status-dot ${n.read ? "is-read" : "is-unread"}`}
                      aria-hidden="true"
                    />
                    <span className="notif-page-body">
                      <span className="notif-title">{n.title}</span>
                      {n.message ? <span className="notif-msg">{n.message}</span> : null}
                      {n.createdAt ? (
                        <span className="faint notif-when" title={formatDate(n.createdAt)}>
                          {relativeTime(n.createdAt)}
                        </span>
                      ) : null}
                    </span>
                  </button>
                  <div className="notif-page-actions">
                    {n.action ? (
                      <button
                        type="button"
                        className="btn ghost sm"
                        onClick={() => onOpen({ ...n, to: n.action!.to })}
                      >
                        {n.action.label}
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="btn ghost sm notif-page-toggle"
                      disabled={togglingIds.has(n.id)}
                      onClick={() => onToggleRead(n)}
                    >
                      {n.read ? "Mark unread" : "Mark read"}
                      <span className="sr-only"> — {n.title}</span>
                    </button>
                  </div>
                </li>
              ))}
            </ul>
            {hasMore ? (
              <div className="notif-page-more">
                <button
                  type="button"
                  className="btn"
                  disabled={isFetchingMore}
                  onClick={onLoadMore}
                >
                  {isFetchingMore ? "Loading…" : "Load more"}
                </button>
              </div>
            ) : null}
          </>
        )}
      </div>
    </div>
  );
}

export function NotificationsPage() {
  const [filter, setFilter] = useState<NotificationFilter>("all");
  const [markingAll, setMarkingAll] = useState(false);
  const [togglingIds, setTogglingIds] = useState<Set<string>>(() => new Set());
  const navigate = useNavigate();
  const toast = useToast();
  const queryClient = useQueryClient();

  const query = useInfiniteQuery({
    queryKey: ["notifications", "page", filter],
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      apiGet<NotificationsResponse>(
        `/api/notifications?limit=${PAGE_SIZE}&offset=${pageParam}&filter=${filter}`,
      ),
    getNextPageParam: (lastPage) => lastPage.nextOffset ?? undefined,
  });

  const items = useMemo<NotificationItem[]>(() => {
    const pages = query.data?.pages ?? [];
    const seen = new Set<string>();
    const out: NotificationItem[] = [];
    for (const page of pages) {
      const list = page.data ?? page.notifications ?? [];
      if (!Array.isArray(list)) continue;
      for (let i = 0; i < list.length; i += 1) {
        const item = toNotification(list[i], out.length + i);
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        out.push(item);
      }
    }
    return out;
  }, [query.data]);

  const unreadCount = query.data?.pages[0]?.unreadCount ?? items.filter((n) => !n.read).length;

  const markAllRead = async () => {
    setMarkingAll(true);
    try {
      await markNotificationsReadApi({ all: true });
      await queryClient.invalidateQueries({ queryKey: ["notifications"] });
    } catch (err) {
      toast(`Couldn't update notifications: ${errorMessage(err)}`, "error");
    } finally {
      setMarkingAll(false);
    }
  };

  const toggleRead = async (n: NotificationItem) => {
    setTogglingIds((prev) => new Set(prev).add(n.id));
    try {
      await setNotificationReadState(n.id, !n.read);
      await queryClient.invalidateQueries({ queryKey: ["notifications"] });
    } catch (err) {
      toast(`Couldn't update notification: ${errorMessage(err)}`, "error");
    } finally {
      setTogglingIds((prev) => {
        const next = new Set(prev);
        next.delete(n.id);
        return next;
      });
    }
  };

  const openNotification = (n: NotificationItem) => {
    if (!n.read) {
      void markNotificationsReadApi({ ids: [n.id] })
        .then(() => queryClient.invalidateQueries({ queryKey: ["notifications"] }))
        .catch(() => {});
    }
    const { path, search } = splitInternalLink(n.to);
    navigate({ to: path, search });
  };

  return (
    <NotificationsListView
      filter={filter}
      onFilterChange={setFilter}
      items={items}
      unreadCount={unreadCount}
      isLoading={query.isLoading}
      isError={query.isError}
      hasMore={Boolean(query.hasNextPage)}
      isFetchingMore={query.isFetchingNextPage}
      markingAll={markingAll}
      togglingIds={togglingIds}
      onRetry={() => void query.refetch()}
      onMarkAllRead={() => void markAllRead()}
      onOpen={openNotification}
      onToggleRead={(n) => void toggleRead(n)}
      onLoadMore={() => void query.fetchNextPage()}
    />
  );
}
