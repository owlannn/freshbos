import { describe, expect, it } from "vite-plus/test";
import { renderToStaticMarkup } from "react-dom/server";
import { BellNotificationRow } from "../components/shell";
import { titleForPath } from "../lib/page-title";
import type { NotificationItem } from "../lib/notifications";
import { NotificationsListView } from "./notifications";

const sampleItems: NotificationItem[] = [
  {
    id: "event-10",
    title: "Invoice 0042 paid in full",
    message: "Acme Inc. paid $500.00.",
    createdAt: "2026-12-20T12:00:00.000Z",
    to: "/invoices/inv-1",
    read: false,
    action: { label: "Send a thank you", to: "/invoices/inv-1?email=thanks" },
  },
  {
    id: "event-9",
    title: "Estimate E-1 accepted",
    message: "Accepted by Jane Doe.",
    createdAt: "2026-12-19T12:00:00.000Z",
    to: "/estimates/est-1",
    read: true,
    action: null,
  },
];

describe("BellNotificationRow (#694)", () => {
  it("renders a sibling read/unread toggle button linked to the title via aria-describedby", () => {
    const unreadHtml = renderToStaticMarkup(
      <BellNotificationRow item={sampleItems[0]} onOpen={() => {}} onToggleRead={() => {}} />,
    );
    expect(unreadHtml).toContain('class="notif-row unread"');
    const titleId = unreadHtml.match(/<span id="([^"]+)" class="notif-title">/)?.[1];
    expect(titleId).toBeTruthy();
    // Toggle button is a sibling, never nested inside the row navigation button.
    expect(unreadHtml).toContain(
      `</button><button type="button" class="notif-read-toggle is-unread" aria-label="Mark as read" aria-describedby="${titleId}" title="Mark as read"`,
    );
    expect(unreadHtml).toContain("Send a thank you");

    const readHtml = renderToStaticMarkup(
      <BellNotificationRow item={sampleItems[1]} onOpen={() => {}} onToggleRead={() => {}} />,
    );
    const readTitleId = readHtml.match(/<span id="([^"]+)" class="notif-title">/)?.[1];
    expect(readTitleId).toBeTruthy();
    expect(readHtml).not.toContain('class="notif-row unread"');
    expect(readHtml).toContain(
      `aria-label="Mark as unread" aria-describedby="${readTitleId}" title="Mark as unread"`,
    );
  });
});

describe("NotificationsListView (#694)", () => {
  const baseProps = {
    filter: "all" as const,
    onFilterChange: () => {},
    items: sampleItems,
    unreadCount: 1,
    isLoading: false,
    isError: false,
    hasMore: true,
    isFetchingMore: false,
    markingAll: false,
    togglingIds: new Set<string>(),
    onRetry: () => {},
    onMarkAllRead: () => {},
    onOpen: () => {},
    onToggleRead: () => {},
    onLoadMore: () => {},
  };

  it("renders tabs, Mark all as read, per-item read/unread toggles, and Load more", () => {
    const html = renderToStaticMarkup(<NotificationsListView {...baseProps} />);
    expect(html).toContain("<h1>Notifications</h1>");
    expect(html).toContain("Mark all as read");
    expect(html).toContain('role="tablist"');
    expect(html).toContain('role="tab" aria-selected="true"');
    expect(html).toContain("Unread");
    expect(html).toContain("(1)");
    expect(html).toContain('<ul class="notif-page-list" role="list">');
    expect(html).toContain(
      'Mark read<span class="sr-only"> — Invoice 0042 paid in full</span></button>',
    );
    expect(html).toContain(
      'Mark unread<span class="sr-only"> — Estimate E-1 accepted</span></button>',
    );
    expect(html).toContain(">Load more</button>");
  });

  it("hides Mark all as read and Load more when none apply, and renders empty/error states", () => {
    const emptyUnread = renderToStaticMarkup(
      <NotificationsListView
        {...baseProps}
        filter="unread"
        items={[]}
        unreadCount={0}
        hasMore={false}
      />,
    );
    expect(emptyUnread).not.toContain("Mark all as read");
    expect(emptyUnread).not.toContain("Load more");
    expect(emptyUnread).toContain("No unread notifications.");

    const emptyAll = renderToStaticMarkup(
      <NotificationsListView {...baseProps} items={[]} unreadCount={0} hasMore={false} />,
    );
    expect(emptyAll).toContain("You&#x27;re all caught up.");

    const errored = renderToStaticMarkup(
      <NotificationsListView {...baseProps} items={[]} isError={true} />,
    );
    expect(errored).toContain("Couldn&#x27;t load notifications.");
    expect(errored).toContain(">Retry</button>");
  });

  it("maps /notifications to the Notifications page title", () => {
    expect(titleForPath("/notifications")).toBe("Notifications");
  });
});
