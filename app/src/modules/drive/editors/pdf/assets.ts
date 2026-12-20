// Everything the PDF engine loads, served by OMZ itself: the pdfium wasm and the Noto fallback fonts (OFL-1.1).
// Pdfium asks for those fonts only when a PDF uses a font it does not embed for a script such as Japanese or Arabic.
// Without these settings EmbedPDF fetches all of them from a public CDN. The font packages only export their metadata,
// so the files are imported by path.
import type { FontFallbackConfig } from "@embedpdf/engines/pdfium";
import { FontCharset } from "@embedpdf/models";
import wasm from "@embedpdf/pdfium/pdfium.wasm?url";

import arabicBold from "../../../../../node_modules/@embedpdf/fonts-arabic/fonts/NotoNaskhArabic-Bold.ttf?url";
import arabic from "../../../../../node_modules/@embedpdf/fonts-arabic/fonts/NotoNaskhArabic-Regular.ttf?url";
import hebrewBold from "../../../../../node_modules/@embedpdf/fonts-hebrew/fonts/NotoSansHebrew-Bold.ttf?url";
import hebrew from "../../../../../node_modules/@embedpdf/fonts-hebrew/fonts/NotoSansHebrew-Regular.ttf?url";
import japanese from "../../../../../node_modules/@embedpdf/fonts-jp/fonts/NotoSansJP-Regular.otf?url";
import korean from "../../../../../node_modules/@embedpdf/fonts-kr/fonts/NotoSansKR-Regular.otf?url";
import latinBold from "../../../../../node_modules/@embedpdf/fonts-latin/fonts/NotoSans-Bold.ttf?url";
import latin from "../../../../../node_modules/@embedpdf/fonts-latin/fonts/NotoSans-Regular.ttf?url";
import simplified from "../../../../../node_modules/@embedpdf/fonts-sc/fonts/NotoSansHans-Regular.otf?url";
import traditional from "../../../../../node_modules/@embedpdf/fonts-tc/fonts/NotoSansHant-Regular.otf?url";

/** The engine runs in a worker started from a blob, so every URL it gets is absolute (same origin as the app). */
const absolute = (path: string): string => new URL(path, document.baseURI).href;

export const wasmUrl = (): string => absolute(wasm);

const pair = (regular: string, bold: string) => [
  { url: absolute(regular), weight: 400 },
  { url: absolute(bold), weight: 700 },
];

/** Same charsets as EmbedPDF's CDN default; regular and bold, regular only for the large CJK fonts. */
export function fontFallback(): FontFallbackConfig {
  const latinPair = pair(latin, latinBold);
  return {
    fonts: {
      [FontCharset.SHIFTJIS]: { url: absolute(japanese), weight: 400 },
      [FontCharset.HANGEUL]: { url: absolute(korean), weight: 400 },
      [FontCharset.GB2312]: { url: absolute(simplified), weight: 400 },
      [FontCharset.CHINESEBIG5]: { url: absolute(traditional), weight: 400 },
      [FontCharset.ARABIC]: pair(arabic, arabicBold),
      [FontCharset.HEBREW]: pair(hebrew, hebrewBold),
      [FontCharset.CYRILLIC]: latinPair,
      [FontCharset.GREEK]: latinPair,
      [FontCharset.VIETNAMESE]: latinPair,
    },
  };
}
