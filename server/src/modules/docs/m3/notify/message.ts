/** The words and link of one docs notification. */

import { sortKeys } from "../../../../core/index.ts";
import { Notification, type Notification as NotifyNotification } from "../../../notify/index.ts";

import { Kind, type Outgoing } from "./index.ts";

/** What a notification says about its page (`Default`: both empty). */
export interface PageLine {
  title: string;
  space_key: string;
}

/** `PageLine::default()`. */
export function emptyPageLine(): PageLine {
  return { title: "", space_key: "" };
}

/** The notification `item` becomes, caused by `by` whose name is `who`. */
export function notification(item: Outgoing, by: string, who: string, page: PageLine): NotifyNotification {
  const trimmed = page.title.trim();
  const title = trimmed === "" ? "Untitled" : trimmed;
  const raw = item.data["level"];
  const level = typeof raw === "string" ? raw : "view";
  let heading: string;
  switch (item.kind) {
    case Kind.Mention:
      heading =
        item.comment_id !== null
          ? `${who} mentioned you in a comment on ${title}`
          : `${who} mentioned you in ${title}`;
      break;
    case Kind.Comment:
      heading = `${who} commented on ${title}`;
      break;
    case Kind.Reply:
      heading = `${who} replied on ${title}`;
      break;
    case Kind.WatchUpdate:
      heading = `${who} edited ${title}`;
      break;
    case Kind.Share:
      heading = `${who} shared ${title} with you`;
      break;
    case Kind.AccessRequest:
      heading = `${who} asks for ${level} access to ${title}`;
      break;
    case Kind.AccessGranted:
      heading = `${who} gave you ${level} access to ${title}`;
      break;
  }
  const data: Record<string, unknown> = { ...item.data };
  data["page_id"] = item.page_id;
  data["space_key"] = page.space_key;
  data["docs_kind"] = Kind.name(item.kind);
  if (item.comment_id !== null) {
    data["comment_id"] = item.comment_id;
  }
  const note = Notification.new(
    Kind.notifyKind(item.kind),
    heading,
    item.excerpt ?? title,
    `/docs/pages/${item.page_id}`,
  );
  return {
    ...note,
    actor: by,
    thread: `docs:${item.page_id}`,
    data: sortKeys(data),
  };
}
