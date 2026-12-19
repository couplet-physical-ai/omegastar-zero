// The Chat forms' field rules. The chat module adds no checks of its own.
// `server/src/modules/chat/routes.ts` (`proxyApi`, `chatSend`, `permissionFor`) hands every write to the chat server,
// Zulip. These rules mirror its limits: `Stream.MAX_NAME_LENGTH`, `Stream.MAX_DESCRIPTION_LENGTH`,
// `MAX_TOPIC_NAME_LENGTH`, `settings.MAX_MESSAGE_LENGTH` and `UserStatus.MAX_STATUS_TEXT_LENGTH`.
// Edit profile also saves to People, whose checks are `validateUpdate` in `server/src/modules/people/validation.ts`.
// `rules.test.ts` reads the server files.
import type { FormRules } from "../../ui";
import { MAX_NAME, MAX_TITLE } from "../people/rules";

export const MAX_CHANNEL_NAME = 60;
export const MAX_CHANNEL_DESCRIPTION = 1024;
export const MAX_TOPIC = 60;
export const MAX_MESSAGE = 10_000;
export const MAX_STATUS_TEXT = 60;
export const MAX_PRONOUNS = 60;
export const MAX_TIMEZONE = 100;

/** What the proxy asks of anyone who writes to chat, creating a channel included (`permission_for`). */
export const CHAT_WRITE = "chat:write";

export interface ChannelValues {
  name: string;
  description: string;
  isPrivate: boolean;
}

export const channelRules: FormRules<ChannelValues> = {
  name: { required: true, maxLength: MAX_CHANNEL_NAME },
  description: { maxLength: MAX_CHANNEL_DESCRIPTION },
};

/** The chat server names `subscriptions` and `invite_only`, the parameters the form sends. */
export const channelServerFields = { subscriptions: "name", invite_only: "isPrivate" } as const;

export interface ComposeValues {
  content: string;
  topic: string;
}

export const composeRules: FormRules<ComposeValues> = {
  content: { label: "Message", required: true, maxLength: MAX_MESSAGE },
  topic: { label: "Topic", maxLength: MAX_TOPIC },
};

/** An edit keeps some text: emptying a message is what Delete is for. */
export const editRules: FormRules<{ content: string }> = {
  content: { label: "Message", required: true, requiredMessage: "Write the message, or delete it instead.", maxLength: MAX_MESSAGE },
};

export interface NewDmValues {
  people: number[];
}

export const newDmRules: FormRules<NewDmValues> = {
  people: { label: "People", required: true, requiredMessage: "Pick at least one person." },
};

export interface ProfileValues {
  name: string;
  title: string;
  pronouns: string;
  timezone: string;
  statusText: string;
  statusEmoji: string;
}

export const profileRules: FormRules<ProfileValues> = {
  name: { label: "Full name", required: true, maxLength: MAX_NAME },
  title: { maxLength: MAX_TITLE },
  pronouns: { maxLength: MAX_PRONOUNS },
  timezone: { label: "Time zone", maxLength: MAX_TIMEZONE },
  statusText: { label: "Status", maxLength: MAX_STATUS_TEXT },
};

/**
 * People's `error.fields` names for the profile's fields (`PATCH /api/v1/people/{id}`); `name`, `title`, `pronouns`
 * and `timezone` are the form's own names. A refused photo names `file`, which the form reports as a photo failure.
 */
export const profileServerFields = { status_text: "statusText", status_emoji: "statusEmoji" } as const;
