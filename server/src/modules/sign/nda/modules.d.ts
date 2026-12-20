/// Starter bodies are imported as text (`with { type: "text" }`), which Bun embeds in the binary.
declare module "*.html" {
  const text: string;
  export default text;
}

/// pdfmake 0.3 ships no types. Only what `pdf.ts` uses of its bundled build is declared.
declare module "pdfmake/build/pdfmake.js" {
  export interface OutputDocument {
    getBuffer(): Promise<Uint8Array>;
  }
  export interface PdfMake {
    /** Font files by name, base64; fonts then name their files. */
    addVirtualFileSystem(vfs: Record<string, string>): void;
    setFonts(fonts: Record<string, Record<string, string>>): void;
    setUrlAccessPolicy(policy: (url: string) => boolean): void;
    /** pdfmake's field for the local file policy (the Node build sets it with `setLocalAccessPolicy`). */
    localAccessPolicy: ((path: string) => boolean) | undefined;
    createPdf(definition: Record<string, unknown>, options?: Record<string, unknown>): OutputDocument;
  }
  const pdfmake: PdfMake;
  export default pdfmake;
}

/// The Roboto fonts pdfmake ships, base64 by file name.
declare module "pdfmake/build/vfs_fonts.js" {
  const vfs: Record<string, string>;
  export default vfs;
}
