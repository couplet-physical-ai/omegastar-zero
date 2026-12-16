// Which nodes render through a React view (in both the static walker and the editor's node views).
import type { ComponentType, ReactNode } from "react";
import type { ViewProps } from "./kit";
import { DateView, EmojiView, EntityLinkView, MathView, MentionView, PageLinkView, StatusView } from "./inline";
import { EmbedView, FileView, ImageView, LinkCardView } from "./media";
import { ChildPagesView, CodeBlockView, DecisionItemView, DiagramView, ExpandView, IncludeView, MathBlockView, PanelView, TocView } from "./blocks";

export interface ViewEntry {
  View: ComponentType<ViewProps<any> & { children?: ReactNode }>;
  inline: boolean;
  /** Outer element tag of the node view when not div/span (e.g. li inside a list). */
  outer?: string;
  /** Code-like nodes get their text as a prop. */
  text?: boolean;
}

export const VIEWS: Record<string, ViewEntry> = {
  mention: { View: MentionView, inline: true },
  pageLink: { View: PageLinkView, inline: true },
  entityLink: { View: EntityLinkView, inline: true },
  date: { View: DateView, inline: true },
  status: { View: StatusView, inline: true },
  emoji: { View: EmojiView, inline: true },
  math: { View: MathView, inline: true },
  image: { View: ImageView, inline: false },
  file: { View: FileView, inline: false },
  embed: { View: EmbedView, inline: false },
  linkCard: { View: LinkCardView, inline: false },
  panel: { View: PanelView, inline: false },
  expand: { View: ExpandView, inline: false },
  decisionItem: { View: DecisionItemView, inline: false, outer: "li" },
  codeBlock: { View: CodeBlockView, inline: false, text: true },
  mathBlock: { View: MathBlockView, inline: false, text: true },
  diagram: { View: DiagramView, inline: false, text: true },
  toc: { View: TocView, inline: false },
  childPages: { View: ChildPagesView, inline: false },
  include: { View: IncludeView, inline: false },
};

/** The view for a document's type name: own entries only (a node named "constructor" has no view). */
export const viewOf = (type: string): ViewEntry | undefined => (Object.hasOwn(VIEWS, type) ? VIEWS[type] : undefined);
