// The `:shortcode:` names `fromMarkdown` turns into `emoji` nodes (unknown shortcodes stay text).

const SHORTCODES: readonly (readonly [string, string])[] = [
  ["+1", "👍"],
  ["-1", "👎"],
  ["100", "💯"],
  ["bell", "🔔"],
  ["blush", "😊"],
  ["bookmark", "🔖"],
  ["books", "📚"],
  ["boom", "💥"],
  ["bug", "🐛"],
  ["bulb", "💡"],
  ["calendar", "📆"],
  ["chart_with_upwards_trend", "📈"],
  ["check", "✔️"],
  ["clap", "👏"],
  ["clipboard", "📋"],
  ["coffee", "☕"],
  ["construction", "🚧"],
  ["cry", "😢"],
  ["dart", "🎯"],
  ["exclamation", "❗"],
  ["eyes", "👀"],
  ["fire", "🔥"],
  ["gear", "⚙️"],
  ["grin", "😁"],
  ["grinning", "😀"],
  ["hammer", "🔨"],
  ["heart", "❤️"],
  ["heavy_check_mark", "✔️"],
  ["hourglass", "⌛"],
  ["information_source", "ℹ️"],
  ["joy", "😂"],
  ["key", "🔑"],
  ["laughing", "😆"],
  ["link", "🔗"],
  ["lock", "🔒"],
  ["mag", "🔍"],
  ["memo", "📝"],
  ["muscle", "💪"],
  ["no_entry", "⛔"],
  ["ok_hand", "👌"],
  ["pencil", "📝"],
  ["point_right", "👉"],
  ["pray", "🙏"],
  ["pushpin", "📌"],
  ["question", "❓"],
  ["raised_hands", "🙌"],
  ["recycle", "♻️"],
  ["red_circle", "🔴"],
  ["rocket", "🚀"],
  ["rotating_light", "🚨"],
  ["see_no_evil", "🙈"],
  ["shipit", "🐿️"],
  ["slightly_smiling_face", "🙂"],
  ["smile", "😄"],
  ["smiley", "😃"],
  ["sob", "😭"],
  ["sparkles", "✨"],
  ["star", "⭐"],
  ["stop_sign", "🛑"],
  ["sunny", "☀️"],
  ["sweat_smile", "😅"],
  ["tada", "🎉"],
  ["thinking", "🤔"],
  ["thumbsdown", "👎"],
  ["thumbsup", "👍"],
  ["trophy", "🏆"],
  ["warning", "⚠️"],
  ["wave", "👋"],
  ["white_check_mark", "✅"],
  ["wink", "😉"],
  ["wrench", "🔧"],
  ["x", "❌"],
  ["zap", "⚡"],
];

/** The emoji for a known shortcode name (`rocket` → `🚀`). */
export function charFor(name: string): string | undefined {
  return SHORTCODES.find(([n]) => n === name)?.[1];
}

/** The known shortcode `name` when `s` (the text after a `:`) starts with `name:`. */
export function shortcodeAt(s: string): [string, string] | undefined {
  // `s.char_indices().take(40).find(|(_, c)| *c == ':')`: the first 40 code points.
  let end: number | undefined;
  let i = 0;
  for (let n = 0; n < 40 && i < s.length; n++) {
    const cp = s.codePointAt(i) as number;
    if (cp === 0x3a) {
      end = i;
      break;
    }
    i += cp >= 0x10000 ? 2 : 1;
  }
  if (end === undefined) return undefined;
  const name = s.slice(0, end);
  const c = charFor(name);
  return c === undefined ? undefined : [name, c];
}
