import { useEffect, useMemo, useState } from "react";

import { Sheet } from "../../ui";
import { type EmojiCatalog, type EmojiEntry, QUICK, emojiChar, loadCatalog, searchEmoji } from "./emoji";
import { EmojiGlyph, Popover, usePhone } from "./parts";

export function EmojiPicker({
  onPick,
  onClose,
  realmEmoji,
  className = "",
  anchor,
}: {
  onPick: (name: string) => void;
  onClose: () => void;
  realmEmoji: Record<string, string>;
  className?: string;
  anchor?: DOMRect;
}) {
  const phone = usePhone();
  const [query, setQuery] = useState("");
  const [catalog, setCatalog] = useState<EmojiCatalog | null>(null);
  useEffect(() => {
    let live = true;
    void loadCatalog().then((c) => live && setCatalog(c));
    return () => {
      live = false;
    };
  }, []);

  const realm = Object.entries(realmEmoji);
  const results = useMemo<EmojiEntry[] | null>(() => {
    if (!query.trim()) return null;
    return searchEmoji(catalog ? catalog.categories.flatMap((c) => c.emoji) : [], query.trim(), 80);
  }, [query, catalog]);

  const cell = (e: EmojiEntry) => (
    <button type="button" key={e.code} className="chat-emoji-cell" title={`:${e.name}:`} aria-label={e.name} onClick={() => onPick(e.name)}>
      {emojiChar(e.code)}
    </button>
  );

  const body = (
    <>
      <input
        className="ui-input"
        placeholder="Search emoji"
        value={query}
        // On a phone the keyboard would cover the grid, so the search waits for a tap there.
        autoFocus={!phone}
        onChange={(e) => setQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          // The picker can sit inside the composer's form: Enter picks, it never sends.
          e.preventDefault();
          if (results?.[0]) onPick(results[0].name);
        }}
        aria-label="Search emoji"
      />
      <div className="chat-emoji-scroll">
        {results ? (
          <>
            <div className="chat-emoji-grid">
              {realm
                .filter(([name]) => name.includes(query.trim().toLowerCase()))
                .map(([name, url]) => (
                  <button type="button" key={`realm:${name}`} className="chat-emoji-cell" title={`:${name}:`} onClick={() => onPick(name)}>
                    <EmojiGlyph name={name} realmUrl={url} />
                  </button>
                ))}
              {results.map(cell)}
            </div>
            {results.length === 0 ? <p className="chat-muted chat-pad">No emoji match “{query}”.</p> : null}
          </>
        ) : (
          <>
            <h4>Frequently used</h4>
            <div className="chat-emoji-grid">{QUICK.map(cell)}</div>
            {realm.length ? (
              <>
                <h4>Custom</h4>
                <div className="chat-emoji-grid">
                  {realm.map(([name, url]) => (
                    <button type="button" key={name} className="chat-emoji-cell" title={`:${name}:`} onClick={() => onPick(name)}>
                      <EmojiGlyph name={name} realmUrl={url} />
                    </button>
                  ))}
                </div>
              </>
            ) : null}
            {catalog?.categories.map((c) => (
              <section key={c.name}>
                <h4>{c.name}</h4>
                <div className="chat-emoji-grid">{c.emoji.map(cell)}</div>
              </section>
            ))}
          </>
        )}
      </div>
    </>
  );

  if (phone) {
    return (
      <Sheet open title="Emoji" onClose={onClose}>
        <div className="chat-emoji-picker chat-emoji-sheet">{body}</div>
      </Sheet>
    );
  }
  return (
    <Popover onClose={onClose} className={`chat-emoji-picker ${className}`} anchor={anchor}>
      {body}
    </Popover>
  );
}
