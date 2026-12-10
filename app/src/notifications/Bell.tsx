import "./notifications.css";

import { useRouter } from "../shell/router";
import { useSession } from "../shell/session";
import { Icon } from "../ui";
import { useNotifyRuntime } from "./runtime";
import { useInbox } from "./store";

/** The unread count as the bell shows it. */
export const countLabel = (count: number): string => (count > 99 ? "99+" : String(count));

/** Whether the server runs the notify module. */
export function useNotifyEnabled(): boolean {
  const { modules } = useSession();
  return modules?.some((module) => module.id === "notify" && module.enabled) ?? false;
}

/** The header bell: the unread count, and the way to the Notifications screen. It also runs the inbox and, on the iPhone, push. */
export function NotificationBell() {
  const enabled = useNotifyEnabled();
  const { path, navigate } = useRouter();
  const store = useNotifyRuntime(enabled, navigate);
  const { unread } = useInbox(store);
  if (!enabled) return null;
  const label = unread > 0 ? `Notifications, ${unread} unread` : "Notifications";
  return (
    <button
      type="button"
      className="ui-btn ui-btn--icon ui-btn--ghost notify-bell"
      aria-label={label}
      title={label}
      aria-current={path === "/notifications" ? "page" : undefined}
      onClick={() => navigate("/notifications")}
    >
      <Icon name="bell" size={16} />
      {unread > 0 ? <span className="notify-bell__count">{countLabel(unread)}</span> : null}
    </button>
  );
}
