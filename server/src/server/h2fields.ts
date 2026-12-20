//! A client's HTTP/2 header blocks, with leading and trailing spaces and tabs cut from each field value.
//!
//! Bun 1.4.3 resets a stream whose request holds such a value, as RFC 9113 §8.2.1 allows. Bun 1.4.5 does the same.
//! The check is `validFieldValue` in Bun's `packages/bun-uws/src/Http2Context.h`, and no `Bun.serve` option turns it off.
//! hyper's h2 in v0.2.5 took the value as it came, so `Authorization: Bearer ` got its 401 over HTTP/2 too.
//!
//! Fetch's `Headers` trims the value, so the app sees what HTTP/1.1 gives it.
//! A connection passes byte for byte until its first block with such a value. From then on every block goes out
//! again as literals the server does not index (RFC 7541 §6.2.2), so the server's decoder never needs the client's
//! dynamic table.
//!
//! Bytes this reader cannot follow pass unchanged. The server answers them as it always did.

// KEEP(H2: Bun.serve's HTTP/2 refuses edge whitespace that v0.2.5 answered, and npm has no maintained HPACK package;
// evidence server/src/server/h2fields.test.ts, server/src/server/http2.test.ts)

/// The client connection preface (RFC 9113 §3.4).
const PREFACE = new TextEncoder().encode("PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n");
const FRAME_HEADER = 9;
const HEADERS = 0x1;
const PUSH_PROMISE = 0x5;
const CONTINUATION = 0x9;
const GOAWAY = 0x7;
const END_STREAM = 0x1;
const END_HEADERS = 0x4;
const PADDED = 0x8;
const PRIORITY = 0x20;
/// The SETTINGS_MAX_FRAME_SIZE and SETTINGS_HEADER_TABLE_SIZE Bun's server announces, which are also the defaults.
const MAX_FRAME = 16_384;
const MAX_TABLE = 4096;
/// The most header block bytes held while waiting for its last frame.
const MAX_BLOCK = 256 * 1024;

/// One field of a header block, as bytes.
export interface Field {
  name: Uint8Array;
  value: Uint8Array;
  /// The client sent it as never indexed (RFC 7541 §6.2.3).
  never: boolean;
}

/// Reads a client's byte stream and returns the bytes for the server.
export class FieldTrimmer {
  #state: "preface" | "frames" | "through" = "preface";
  #pending: Uint8Array = new Uint8Array(0);
  /// Payload bytes of the current frame still to pass unread.
  #skip = 0;
  #block: Block | undefined;
  readonly #decoder = new Decoder();
  #rewriting = false;

  /// The bytes to send the server for `chunk`, in order.
  push(chunk: Uint8Array): Uint8Array[] {
    if (this.#state === "through") return [chunk];
    const out: Uint8Array[] = [];
    const data = this.#pending.length === 0 ? chunk : concat([this.#pending, chunk]);
    this.#pending = new Uint8Array(0);
    // The bytes from `run` to `at` pass as they came, in one piece.
    let run = 0;
    let at = 0;
    while (at < data.length) {
      if (this.#skip > 0) {
        const end = Math.min(data.length, at + this.#skip);
        this.#skip -= end - at;
        at = end;
        continue;
      }
      if (this.#state === "preface") {
        if (data.length - at < PREFACE.length) break;
        if (!startsWith(data.subarray(at), PREFACE)) return this.#through(out, data.subarray(run));
        at += PREFACE.length;
        this.#state = "frames";
        continue;
      }
      if (data.length - at < FRAME_HEADER) break;
      const length = ((data[at] as number) << 16) | ((data[at + 1] as number) << 8) | (data[at + 2] as number);
      const type = data[at + 3] as number;
      const header = type === HEADERS || type === CONTINUATION;
      // A held block leaves `run` at `at`, so the held frames still go out first.
      if (type === PUSH_PROMISE || (this.#block !== undefined && type !== CONTINUATION) || (header && length > MAX_FRAME)) {
        return this.#through(out, data.subarray(run));
      }
      if (!header) {
        at += FRAME_HEADER;
        this.#skip = length;
        continue;
      }
      if (data.length - at < FRAME_HEADER + length) break;
      const end = at + FRAME_HEADER + length;
      const verdict = this.#header(data.subarray(at, end));
      if (verdict === undefined) {
        at = end;
        continue;
      }
      if (at > run) out.push(data.subarray(run, at));
      out.push(...verdict.parts);
      at = end;
      run = end;
      if (verdict.lost) return this.#through(out, data.subarray(at));
    }
    if (at > run) out.push(data.subarray(run, at));
    if (at < data.length) this.#pending = data.slice(at);
    return out;
  }

  /// What replaces a HEADERS or CONTINUATION frame and the frames held before it.
  /// `undefined` means the frame passes as it came.
  #header(frame: Uint8Array): Verdict | undefined {
    const flags = frame[4] as number;
    const stream = readStream(frame);
    let block = this.#block;
    if ((frame[3] as number) === HEADERS) {
      let start = FRAME_HEADER;
      let padding = 0;
      if ((flags & PADDED) !== 0) {
        padding = frame[start] ?? 0;
        start += 1;
      }
      const priority = (flags & PRIORITY) === 0 ? undefined : frame.subarray(start, start + 5);
      if (priority !== undefined) start += 5;
      const end = frame.length - padding;
      if (end < start) return { parts: [frame], lost: true };
      block = { stream, endStream: (flags & END_STREAM) !== 0, priority, frames: [frame], fragments: [frame.subarray(start, end)], size: end - start };
    } else {
      if (block === undefined || block.stream !== stream || block.size + frame.length - FRAME_HEADER > MAX_BLOCK) {
        this.#block = undefined;
        return { parts: [...(block?.frames ?? []), frame], lost: true };
      }
      block.frames.push(frame);
      block.fragments.push(frame.subarray(FRAME_HEADER));
      block.size += frame.length - FRAME_HEADER;
    }
    if ((flags & END_HEADERS) === 0) {
      this.#block = block;
      return { parts: [], lost: false };
    }
    this.#block = undefined;
    let fields: Field[];
    try {
      fields = this.#decoder.decode(concat(block.fragments));
    } catch {
      return { parts: block.frames, lost: true };
    }
    if (!this.#rewriting && !fields.some(padded)) return block.frames.length === 1 ? undefined : { parts: block.frames, lost: false };
    this.#rewriting = true;
    return { parts: framesOf(block, encode(fields.map(trimmed))), lost: false };
  }

  /// Sends `rest` and everything after it unread.
  #through(out: Uint8Array[], rest: Uint8Array): Uint8Array[] {
    this.#state = "through";
    if (this.#block !== undefined) out.push(...this.#block.frames);
    this.#block = undefined;
    if (rest.length > 0) out.push(rest);
    return out;
  }
}

/// The bytes that replace a header frame; `lost` when the reader cannot follow the stream after them.
interface Verdict {
  parts: Uint8Array[];
  lost: boolean;
}

/// A header block waiting for its last frame.
interface Block {
  stream: number;
  endStream: boolean;
  priority: Uint8Array | undefined;
  frames: Uint8Array[];
  fragments: Uint8Array[];
  size: number;
}

function readStream(frame: Uint8Array): number {
  return (((frame[5] as number) & 0x7f) << 24) | ((frame[6] as number) << 16) | ((frame[7] as number) << 8) | (frame[8] as number);
}

const SP = 0x20;
const HTAB = 0x09;

function isBlank(byte: number | undefined): boolean {
  return byte === SP || byte === HTAB;
}

/// A regular field whose value starts or ends with a space or a tab. Pseudo-headers stay as they are.
export function padded(field: Field): boolean {
  if (field.name[0] === 0x3a) return false;
  return isBlank(field.value[0]) || isBlank(field.value[field.value.length - 1]);
}

/// `field` with the spaces and tabs at both ends of its value cut.
export function trimmed(field: Field): Field {
  if (!padded(field)) return field;
  let start = 0;
  let end = field.value.length;
  while (start < end && isBlank(field.value[start])) start += 1;
  while (end > start && isBlank(field.value[end - 1])) end -= 1;
  return { ...field, value: field.value.subarray(start, end) };
}

/// HEADERS and CONTINUATION frames with `fragment` for `block`'s stream, each payload at most 16 KiB.
function framesOf(block: Block, fragment: Uint8Array): Uint8Array[] {
  const frames: Uint8Array[] = [];
  let at = 0;
  let first = true;
  do {
    const lead = first && block.priority !== undefined ? block.priority : new Uint8Array(0);
    const take = Math.min(fragment.length - at, MAX_FRAME - lead.length);
    const last = at + take === fragment.length;
    let flags = last ? END_HEADERS : 0;
    if (first) flags |= (block.endStream ? END_STREAM : 0) | (lead.length > 0 ? PRIORITY : 0);
    const frame = new Uint8Array(FRAME_HEADER + lead.length + take);
    const length = lead.length + take;
    frame.set([length >> 16, (length >> 8) & 0xff, length & 0xff, first ? HEADERS : CONTINUATION, flags], 0);
    frame.set([(block.stream >>> 24) & 0x7f, (block.stream >> 16) & 0xff, (block.stream >> 8) & 0xff, block.stream & 0xff], 5);
    frame.set(lead, FRAME_HEADER);
    frame.set(fragment.subarray(at, at + take), FRAME_HEADER + lead.length);
    frames.push(frame);
    at += take;
    first = false;
  } while (at < fragment.length);
  return frames;
}

/// A header block of literals that no decoder indexes, with plain strings.
export function encode(fields: Field[]): Uint8Array {
  const parts: number[] = [];
  for (const field of fields) {
    // Literal without indexing (0x00) or never indexed (0x10), new name (RFC 7541 §6.2.2, §6.2.3).
    parts.push(field.never ? 0x10 : 0x00);
    for (const text of [field.name, field.value]) {
      writeInt(parts, text.length, 7, 0x00);
      for (const byte of text) parts.push(byte);
    }
  }
  return Uint8Array.from(parts);
}

function writeInt(out: number[], value: number, prefix: number, high: number): void {
  const max = (1 << prefix) - 1;
  if (value < max) {
    out.push(high | value);
    return;
  }
  out.push(high | max);
  let rest = value - max;
  while (rest >= 0x80) {
    out.push((rest & 0x7f) | 0x80);
    rest >>>= 7;
  }
  out.push(rest);
}

/// The HPACK decoder of one connection (RFC 7541), with its dynamic table.
export class Decoder {
  /// Newest entry first.
  readonly #table: Array<[Uint8Array, Uint8Array]> = [];
  #size = 0;
  #max = MAX_TABLE;

  /// The fields of a whole header block; throws on anything RFC 7541 calls a decoding error.
  decode(block: Uint8Array): Field[] {
    const fields: Field[] = [];
    const reader = { block, at: 0 };
    let fieldSeen = false;
    while (reader.at < block.length) {
      const first = block[reader.at] as number;
      if ((first & 0x80) !== 0) {
        const [name, value] = this.#entry(readInt(reader, 7));
        fields.push({ name, value, never: false });
        fieldSeen = true;
      } else if ((first & 0x40) !== 0) {
        const field = this.#literal(reader, 6, false);
        this.#add(field.name, field.value);
        fields.push(field);
        fieldSeen = true;
      } else if ((first & 0x20) !== 0) {
        const size = readInt(reader, 5);
        if (fieldSeen || size > MAX_TABLE) throw new Error("bad dynamic table size update");
        this.#max = size;
        this.#evict(0);
      } else {
        fields.push(this.#literal(reader, 4, (first & 0x10) !== 0));
        fieldSeen = true;
      }
    }
    return fields;
  }

  #literal(reader: Reader, prefix: number, never: boolean): Field {
    const index = readInt(reader, prefix);
    const name = index === 0 ? readString(reader) : this.#entry(index)[0];
    return { name, value: readString(reader), never };
  }

  #entry(index: number): [Uint8Array, Uint8Array] {
    if (index === 0) throw new Error("index 0");
    const fixed = STATIC_TABLE[index - 1];
    if (fixed !== undefined) return fixed;
    const entry = this.#table[index - STATIC_TABLE.length - 1];
    if (entry === undefined) throw new Error("index past the table");
    return entry;
  }

  #add(name: Uint8Array, value: Uint8Array): void {
    const size = name.length + value.length + 32;
    this.#evict(size);
    if (size > this.#max) return;
    this.#table.unshift([name, value]);
    this.#size += size;
  }

  /// Drops the oldest entries until `room` more bytes fit.
  #evict(room: number): void {
    while (this.#size + room > this.#max && this.#table.length > 0) {
      const [name, value] = this.#table.pop() as [Uint8Array, Uint8Array];
      this.#size -= name.length + value.length + 32;
    }
  }
}

interface Reader {
  block: Uint8Array;
  at: number;
}

/// An integer with an `prefix`-bit prefix (RFC 7541 §5.1).
function readInt(reader: Reader, prefix: number): number {
  const max = (1 << prefix) - 1;
  let value = (reader.block[reader.at] as number) & max;
  reader.at += 1;
  if (value < max) return value;
  let shift = 0;
  for (;;) {
    const byte = reader.block[reader.at];
    if (byte === undefined || shift > 21) throw new Error("bad integer");
    reader.at += 1;
    value += (byte & 0x7f) * 2 ** shift;
    shift += 7;
    if ((byte & 0x80) === 0) return value;
  }
}

/// A string literal, plain or Huffman coded (RFC 7541 §5.2).
function readString(reader: Reader): Uint8Array {
  if (reader.at >= reader.block.length) throw new Error("missing string");
  const huffman = ((reader.block[reader.at] as number) & 0x80) !== 0;
  const length = readInt(reader, 7);
  const end = reader.at + length;
  if (end > reader.block.length) throw new Error("string past the block");
  const bytes = reader.block.subarray(reader.at, end);
  reader.at = end;
  return huffman ? huffmanDecode(bytes) : bytes;
}

/// The Huffman code length of each symbol 0 to 256 (RFC 7541 Appendix B), one character each.
/// The digits stand for 0 to 9 bits, and `A` to `U` for 10 to 30 bits.
/// The code is canonical, so the lengths alone give every code.
const CODE_LENGTHS =
  "DNSSSSSSSOUSSUSSSSSSSSUSSSSSSSSS6AACD68BAA8B8666555666666678F6CAD67777777777777777777777878DJDE6F56565666577666567655677777FBEDSKMKKMMMNMNNNNNONOOMNONNNNLMNMNNOMLKMMNNLNMMOLMNNLLMLNMNNKMMMNMMNQQKJMNMPQQQRRQOPJLQRRQROLLQQSRRRKOKLMLLNMMPPOOQNQRQQRRRRRSRRRRRQU";
const EOS = 256;

/// Canonical decoding tables: per code length, the first code, how many codes and where their symbols start.
const HUFFMAN = (() => {
  const lengths = Array.from(CODE_LENGTHS, (ch) => (ch <= "9" ? ch.charCodeAt(0) - 48 : ch.charCodeAt(0) - 55));
  const symbols = lengths.map((_, symbol) => symbol).toSorted((a, b) => (lengths[a] as number) - (lengths[b] as number) || a - b);
  const first: number[] = Array.from({ length: 31 }, () => 0);
  const count: number[] = Array.from({ length: 31 }, () => 0);
  const offset: number[] = Array.from({ length: 31 }, () => 0);
  for (const length of lengths) count[length] = (count[length] as number) + 1;
  let code = 0;
  let at = 0;
  for (let length = 1; length <= 30; length += 1) {
    first[length] = code;
    offset[length] = at;
    code = (code + (count[length] as number)) << 1;
    at += count[length] as number;
  }
  return { symbols, first, count, offset };
})();

/// The bytes of a Huffman coded string; throws on EOS, a code past 30 bits or bad padding.
export function huffmanDecode(bytes: Uint8Array): Uint8Array {
  const out: number[] = [];
  const { symbols, first, count, offset } = HUFFMAN;
  let code = 0;
  let length = 0;
  for (const byte of bytes) {
    for (let bit = 7; bit >= 0; bit -= 1) {
      code = (code << 1) | ((byte >> bit) & 1);
      length += 1;
      const index = code - (first[length] as number);
      if (index >= 0 && index < (count[length] as number)) {
        const symbol = symbols[(offset[length] as number) + index] as number;
        if (symbol === EOS) throw new Error("EOS in a string");
        out.push(symbol);
        code = 0;
        length = 0;
      } else if (length >= 30) {
        throw new Error("bad Huffman code");
      }
    }
  }
  // Padding is a prefix of EOS: at most 7 bits, all ones.
  if (length > 7 || code !== (1 << length) - 1) throw new Error("bad Huffman padding");
  return Uint8Array.from(out);
}

const encoder = new TextEncoder();

/// RFC 7541 Appendix A.
const STATIC_TABLE: Array<[Uint8Array, Uint8Array]> = (
  [
    [":authority", ""],
    [":method", "GET"],
    [":method", "POST"],
    [":path", "/"],
    [":path", "/index.html"],
    [":scheme", "http"],
    [":scheme", "https"],
    [":status", "200"],
    [":status", "204"],
    [":status", "206"],
    [":status", "304"],
    [":status", "400"],
    [":status", "404"],
    [":status", "500"],
    ["accept-charset", ""],
    ["accept-encoding", "gzip, deflate"],
    ["accept-language", ""],
    ["accept-ranges", ""],
    ["accept", ""],
    ["access-control-allow-origin", ""],
    ["age", ""],
    ["allow", ""],
    ["authorization", ""],
    ["cache-control", ""],
    ["content-disposition", ""],
    ["content-encoding", ""],
    ["content-language", ""],
    ["content-length", ""],
    ["content-location", ""],
    ["content-range", ""],
    ["content-type", ""],
    ["cookie", ""],
    ["date", ""],
    ["etag", ""],
    ["expect", ""],
    ["expires", ""],
    ["from", ""],
    ["host", ""],
    ["if-match", ""],
    ["if-modified-since", ""],
    ["if-none-match", ""],
    ["if-range", ""],
    ["if-unmodified-since", ""],
    ["last-modified", ""],
    ["link", ""],
    ["location", ""],
    ["max-forwards", ""],
    ["proxy-authenticate", ""],
    ["proxy-authorization", ""],
    ["range", ""],
    ["referer", ""],
    ["refresh", ""],
    ["retry-after", ""],
    ["server", ""],
    ["set-cookie", ""],
    ["strict-transport-security", ""],
    ["transfer-encoding", ""],
    ["user-agent", ""],
    ["vary", ""],
    ["via", ""],
    ["www-authenticate", ""],
  ] as const
).map(([name, value]): [Uint8Array, Uint8Array] => [encoder.encode(name), encoder.encode(value)]);

function concat(parts: Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0] as Uint8Array;
  let size = 0;
  for (const part of parts) size += part.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

function startsWith(data: Uint8Array, prefix: Uint8Array): boolean {
  for (let i = 0; i < prefix.length; i += 1) if (data[i] !== prefix[i]) return false;
  return true;
}

/// The highest HTTP/2 stream id.
export const MAX_STREAM_ID = 0x7fff_ffff;

/// A GOAWAY frame with NO_ERROR naming `lastStream` (RFC 9113 §6.8).
export function goawayFrame(lastStream: number): Uint8Array {
  const frame = new Uint8Array(FRAME_HEADER + 8);
  const view = new DataView(frame.buffer);
  view.setUint32(0, (8 << 8) | GOAWAY);
  view.setUint32(FRAME_HEADER, lastStream & MAX_STREAM_ID);
  return frame;
}

/// What an HTTP/2 server sends its client, frame by frame, so the listener can send frames of its own in between.
/// The server's first frame (its SETTINGS, RFC 9113 §3.4) always goes out first.
/// Nothing goes inside a header block: a HEADERS or PUSH_PROMISE without END_HEADERS and its CONTINUATION frames
/// stay together (RFC 9113 §6.10).
export class ServerFrames {
  /// Header bytes of the current frame read so far, and the length they give.
  #head = 0;
  #length = 0;
  #type = 0;
  /// Payload bytes of the current frame still to pass.
  #left = 0;
  #frames = 0;
  /// A header block has begun and its END_HEADERS has not come yet.
  #inBlock = false;
  #queued: Uint8Array[] = [];

  /// The bytes to send the client for `chunk`, in order.
  push(chunk: Uint8Array): Uint8Array[] {
    const out: Uint8Array[] = [];
    // The bytes from `run` to `at` pass as they came, in one piece.
    let run = 0;
    let at = 0;
    while (at < chunk.length) {
      if (this.#left > 0) {
        const end = Math.min(chunk.length, at + this.#left);
        this.#left -= end - at;
        at = end;
        continue;
      }
      if (this.#head === 0 && this.#frames > 0 && !this.#inBlock && this.#queued.length > 0) {
        if (at > run) out.push(chunk.subarray(run, at));
        out.push(...this.#queued.splice(0));
        run = at;
      }
      const byte = chunk[at] as number;
      if (this.#head < 3) this.#length = (this.#length << 8) | byte;
      else if (this.#head === 3) this.#type = byte;
      else if (this.#head === 4) this.#headerFlags(byte);
      this.#head += 1;
      at += 1;
      if (this.#head === FRAME_HEADER) {
        this.#left = this.#length;
        this.#length = 0;
        this.#head = 0;
        this.#frames += 1;
      }
    }
    if (run < chunk.length) out.push(chunk.subarray(run));
    if (this.#between() && this.#queued.length > 0) out.push(...this.#queued.splice(0));
    return out;
  }

  /// `frame` to send now when the server is between two frames.
  /// Otherwise nothing, and `push` sends it at the next boundary.
  insert(frame: Uint8Array): Uint8Array[] {
    if (this.#between() && this.#queued.length === 0) return [frame];
    this.#queued.push(frame);
    return [];
  }

  /// Follows the header blocks by the frame's type and `flags`.
  #headerFlags(flags: number): void {
    if (this.#type === HEADERS || this.#type === PUSH_PROMISE || this.#type === CONTINUATION) {
      this.#inBlock = (flags & END_HEADERS) === 0;
    }
  }

  #between(): boolean {
    return this.#frames > 0 && this.#head === 0 && this.#left === 0 && !this.#inBlock;
  }
}
