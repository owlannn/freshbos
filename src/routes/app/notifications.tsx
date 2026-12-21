import { createFileRoute } from "@tanstack/react-router";
import { NotificationsPage } from "../../client/pages/notifications";

// No permission module: every signed-in team member sees their own notifications (#694).
export const Route = createFileRoute("/notifications")({ component: NotificationsPage });
