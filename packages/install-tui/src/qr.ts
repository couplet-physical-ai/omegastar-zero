import qrcode from "qrcode-generator";

const QUIET = 2;

/**
 * A QR code as rows of half blocks, two modules per cell. `paintLight` draws the light modules (for dark terminals,
 * where the terminal background shows through as the dark modules); otherwise it draws the dark modules.
 */
export function qrRows(text: string, paintLight = true): string[] {
  let size = 0;
  let dark: (row: number, col: number) => boolean = () => false;
  try {
    const qr = qrcode(0, "L");
    qr.addData(text, "Byte");
    qr.make();
    size = qr.getModuleCount();
    dark = (row, col) => qr.isDark(row, col);
  } catch {
    return [];
  }
  const span = size + QUIET * 2;
  const painted = (row: number, col: number): boolean => {
    const r = row - QUIET;
    const c = col - QUIET;
    const isDark = r >= 0 && c >= 0 && r < size && c < size && dark(r, c);
    return paintLight ? !isDark : isDark;
  };
  const rows: string[] = [];
  for (let row = 0; row < span; row += 2) {
    let line = "";
    for (let col = 0; col < span; col += 1) {
      const top = painted(row, col);
      const bottom = row + 1 < span && painted(row + 1, col);
      line += top && bottom ? "█" : top ? "▀" : bottom ? "▄" : " ";
    }
    rows.push(line);
  }
  return rows;
}
