//! Image sniffing by magic bytes, for attachments and the link preview image proxy.
//! It reads the kind, its MIME type and the natural pixel size from the bytes alone, never from a declared type.

/// What the bytes are, judged only by their leading magic.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ImageKind {
    /// PNG.
    Png,
    /// JPEG.
    Jpeg,
    /// GIF, 87a or 89a.
    Gif,
    /// WebP.
    Webp,
    /// AVIF or an AVIF sequence.
    Avif,
    /// A Windows icon.
    Ico,
    /// Not an image.
    None,
}

/// The largest side [`dimensions`] reports. A bigger or zero side is no size at all.
pub const MAX_SIDE: u32 = 20000;

// ---- magic --------------------------------------------------------------------------------------------

/// `s[i..i + 4]` is `magic`.
fn b4(s: &[u8], i: usize, magic: [u8; 4]) -> bool {
    s.get(i..i + 4) == Some(magic.as_slice())
}

/// The brand `avif` or `avis` at `i`.
fn brand(s: &[u8], i: usize) -> bool {
    b4(s, i, *b"avif") || b4(s, i, *b"avis")
}

fn array<const N: usize>(s: &[u8], i: usize) -> Option<[u8; N]> {
    s.get(i..i + N)?.try_into().ok()
}

fn be32(s: &[u8], i: usize) -> Option<u32> {
    array(s, i).map(u32::from_be_bytes)
}

/// Where the leading `ftyp` box ends inside the buffer. A stored size of 0 runs to the end of the file.
fn ftyp_end(s: &[u8]) -> usize {
    let size = be32(s, 0)
        .and_then(|n| usize::try_from(n).ok())
        .unwrap_or(0);
    if size == 0 {
        s.len()
    } else {
        size.min(s.len())
    }
}

/// An ISO-BMFF `ftyp` box at offset 4 whose major brand or one of whose compatible brands is `avif`/`avis`.
/// The compatible brands are the 4-byte words from 16 to the end of the box.
fn avif(s: &[u8]) -> bool {
    if !b4(s, 4, *b"ftyp") {
        return false;
    }
    let compatible = s
        .get(16..ftyp_end(s))
        .is_some_and(|b| b.as_chunks::<4>().0.iter().any(|c| brand(c, 0)));
    brand(s, 8) || compatible
}

/// `89 50 4E 47 0D 0A 1A 0A`.
fn png(s: &[u8]) -> bool {
    s.starts_with(b"\x89PNG\r\n\x1a\n")
}

/// `FF D8 FF`.
fn jpeg(s: &[u8]) -> bool {
    s.starts_with(&[0xFF, 0xD8, 0xFF])
}

/// `GIF87a` or `GIF89a`.
fn gif(s: &[u8]) -> bool {
    s.starts_with(b"GIF87a") || s.starts_with(b"GIF89a")
}

/// `RIFF`, four size bytes, then `WEBP`.
fn webp(s: &[u8]) -> bool {
    b4(s, 0, *b"RIFF") && b4(s, 8, *b"WEBP")
}

/// `00 00 01 00`, an icon directory.
fn ico(s: &[u8]) -> bool {
    s.starts_with(&[0x00, 0x00, 0x01, 0x00])
}

/// The kind the bytes' magic names, checked in this order. Only AVIF can overlap another kind's magic: it loses
/// to JPEG and WebP, and an ICO magic that is also an AVIF `ftyp` (a 256-byte box) is AVIF.
pub fn image_kind(s: &[u8]) -> ImageKind {
    if png(s) {
        ImageKind::Png
    } else if jpeg(s) {
        ImageKind::Jpeg
    } else if gif(s) {
        ImageKind::Gif
    } else if webp(s) {
        ImageKind::Webp
    } else if avif(s) {
        ImageKind::Avif
    } else if ico(s) {
        ImageKind::Ico
    } else {
        ImageKind::None
    }
}

/// The served type of a kind. Anything that is not an image is an opaque download.
pub fn mime(kind: ImageKind) -> &'static str {
    match kind {
        ImageKind::Png => "image/png",
        ImageKind::Jpeg => "image/jpeg",
        ImageKind::Gif => "image/gif",
        ImageKind::Webp => "image/webp",
        ImageKind::Avif => "image/avif",
        ImageKind::Ico => "image/x-icon",
        ImageKind::None => "application/octet-stream",
    }
}

// ---- dimensions ---------------------------------------------------------------------------------------

/// A size [`dimensions`] may report: both sides in `1..=MAX_SIDE`.
fn sized(w: u32, h: u32) -> Option<(u32, u32)> {
    let side = 1..=MAX_SIDE;
    (side.contains(&w) && side.contains(&h)).then_some((w, h))
}

fn le16(s: &[u8], i: usize) -> Option<u32> {
    array(s, i).map(u16::from_le_bytes).map(u32::from)
}

fn be16(s: &[u8], i: usize) -> Option<u16> {
    array(s, i).map(u16::from_be_bytes)
}

fn le24(s: &[u8], i: usize) -> Option<u32> {
    array(s, i).map(|[a, b, c]| u32::from_le_bytes([a, b, c, 0]))
}

fn le32(s: &[u8], i: usize) -> Option<u32> {
    array(s, i).map(u32::from_le_bytes)
}

/// PNG: width and height of the IHDR chunk that must follow the signature.
fn png_size(s: &[u8]) -> Option<(u32, u32)> {
    if !b4(s, 12, *b"IHDR") {
        return None;
    }
    sized(be32(s, 16)?, be32(s, 20)?)
}

/// GIF: the logical screen size.
fn gif_size(s: &[u8]) -> Option<(u32, u32)> {
    sized(le16(s, 6)?, le16(s, 8)?)
}

/// WebP: the first chunk is `VP8 ` (lossy), `VP8L` (lossless) or `VP8X` (extended canvas).
fn webp_size(s: &[u8]) -> Option<(u32, u32)> {
    if b4(s, 12, *b"VP8 ") {
        vp8_size(s)
    } else if b4(s, 12, *b"VP8L") {
        vp8l_size(s)
    } else if b4(s, 12, *b"VP8X") {
        sized(le24(s, 24)? + 1, le24(s, 27)? + 1)
    } else {
        None
    }
}

/// Lossy key frame: 3-byte frame tag, start code 9D 01 2A, then 14-bit width and height.
fn vp8_size(s: &[u8]) -> Option<(u32, u32)> {
    if s.get(23..26) != Some([0x9D, 0x01, 0x2A].as_slice()) {
        return None;
    }
    sized(le16(s, 26)? & 0x3FFF, le16(s, 28)? & 0x3FFF)
}

/// Lossless: signature 2F, then width - 1 and height - 1 as two 14-bit fields.
fn vp8l_size(s: &[u8]) -> Option<(u32, u32)> {
    if s.get(20) != Some(&0x2F) {
        return None;
    }
    let b = le32(s, 21)?;
    sized((b & 0x3FFF) + 1, ((b >> 14) & 0x3FFF) + 1)
}

/// ICO: the first entry of a non-empty directory. A stored side of 0 means 256.
fn ico_size(s: &[u8]) -> Option<(u32, u32)> {
    if s.len() < 22 || le16(s, 4)? == 0 {
        return None;
    }
    let side = |b: &u8| if *b == 0 { 256 } else { u32::from(*b) };
    sized(s.get(6).map(side)?, s.get(7).map(side)?)
}

/// SOF0 to SOF15 carry the frame size. C4 (DHT), C8 (JPG) and CC (DAC) share the range but do not.
fn sof(m: u8) -> bool {
    (0xC0..=0xCF).contains(&m) && m != 0xC4 && m != 0xC8 && m != 0xCC
}

/// Markers with no length field: TEM, RST0 to RST7 and SOI.
fn standalone(m: u8) -> bool {
    m == 0x01 || (0xD0..=0xD8).contains(&m)
}

/// A SOF segment at marker `j`: length (2), precision (1), height (2), width (2).
fn sof_size(s: &[u8], j: usize) -> Option<(u32, u32)> {
    sized(u32::from(be16(s, j + 6)?), u32::from(be16(s, j + 4)?))
}

/// What one JPEG marker says: the size, the end of the scan, or where the next marker starts.
enum Step {
    Done(Option<(u32, u32)>),
    Next(usize),
}

fn jpeg_step(s: &[u8], j: usize) -> Step {
    let Some(&m) = s.get(j) else {
        return Step::Done(None);
    };
    if sof(m) {
        return Step::Done(sof_size(s, j));
    }
    if m == 0xD9 || m == 0xDA {
        return Step::Done(None);
    }
    if standalone(m) {
        return Step::Next(j + 1);
    }
    match be16(s, j + 1) {
        Some(len) => Step::Next(j + 1 + usize::from(len)),
        None => Step::Done(None),
    }
}

/// JPEG: walks the marker segments after SOI until a SOF, never past the buffer.
fn jpeg_size(s: &[u8]) -> Option<(u32, u32)> {
    let mut i: usize = 2;
    // Every step moves forward, so the walk takes at most one step per byte.
    for _ in 0..s.len() {
        if s.get(i) != Some(&0xFF) {
            return None;
        }
        let fill = s
            .get(i + 1..)
            .map_or(0, |t| t.iter().take_while(|&&b| b == 0xFF).count());
        match jpeg_step(s, i + 1 + fill) {
            Step::Done(r) => return r,
            Step::Next(next) => i = next,
        }
    }
    None
}

/// The natural pixel size of `kind` read from the bytes. `None` when absent, truncated or out of range.
pub fn dimensions(s: &[u8], kind: ImageKind) -> Option<(u32, u32)> {
    match kind {
        ImageKind::Png => png_size(s),
        ImageKind::Jpeg => jpeg_size(s),
        ImageKind::Gif => gif_size(s),
        ImageKind::Webp => webp_size(s),
        ImageKind::Ico => ico_size(s),
        ImageKind::Avif | ImageKind::None => None,
    }
}

#[cfg(test)]
mod tests {
    use base64::Engine as _;
    use base64::engine::general_purpose::STANDARD;

    use super::{ImageKind, MAX_SIDE, dimensions, image_kind, mime};

    const PNG_1X1: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

    const KINDS: [ImageKind; 7] = [
        ImageKind::Png,
        ImageKind::Jpeg,
        ImageKind::Gif,
        ImageKind::Webp,
        ImageKind::Avif,
        ImageKind::Ico,
        ImageKind::None,
    ];

    // ---- sample bytes ---------------------------------------------------------------------------------

    fn png_1x1() -> Vec<u8> {
        STANDARD.decode(PNG_1X1).unwrap()
    }

    /// The 1x1 PNG with its IHDR size rewritten.
    fn png(w: u32, h: u32) -> Vec<u8> {
        let mut b = png_1x1();
        b[16..20].copy_from_slice(&w.to_be_bytes());
        b[20..24].copy_from_slice(&h.to_be_bytes());
        b
    }

    /// SOI, APP0, a DHT (C4, not a frame), fill bytes, SOF0 with the size, EOI.
    fn jpeg(w: u16, h: u16) -> Vec<u8> {
        let mut b = vec![0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10];
        b.extend(b"JFIF\0");
        b.extend([1, 1, 0, 0, 1, 0, 1, 0, 0]);
        b.extend([0xFF, 0xC4, 0x00, 0x05, 0x00, 0x00, 0x00, 0xFF, 0xFF]);
        b.extend(sof0(w, h));
        b
    }

    /// A SOF0 segment with the size, then EOI.
    fn sof0(w: u16, h: u16) -> Vec<u8> {
        let mut b = vec![0xFF, 0xC0, 0x00, 0x11, 0x08];
        b.extend(h.to_be_bytes());
        b.extend(w.to_be_bytes());
        b.extend([3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1, 0xFF, 0xD9]);
        b
    }

    /// SOI, then `middle`, then a SOF0 of 7x9.
    fn jpeg_with(middle: &[u8]) -> Vec<u8> {
        let mut b = vec![0xFF, 0xD8];
        b.extend(middle);
        b.extend(sof0(7, 9));
        b
    }

    fn gif(w: u16, h: u16) -> Vec<u8> {
        let mut b = b"GIF89a".to_vec();
        b.extend(w.to_le_bytes());
        b.extend(h.to_le_bytes());
        b.extend([0, 0, 0, b';']);
        b
    }

    fn riff(fourcc: &[u8], body: &[u8]) -> Vec<u8> {
        let mut b = b"RIFF".to_vec();
        b.extend(u32::try_from(body.len() + 12).unwrap().to_le_bytes());
        b.extend(b"WEBP");
        b.extend(fourcc);
        b.extend(u32::try_from(body.len()).unwrap().to_le_bytes());
        b.extend(body);
        b
    }

    fn webp_x(w: u32, h: u32) -> Vec<u8> {
        let mut body = vec![0, 0, 0, 0];
        body.extend(&(w - 1).to_le_bytes()[..3]);
        body.extend(&(h - 1).to_le_bytes()[..3]);
        riff(b"VP8X", &body)
    }

    fn webp_l(w: u32, h: u32) -> Vec<u8> {
        let mut body = vec![0x2F];
        body.extend(((w - 1) | ((h - 1) << 14)).to_le_bytes());
        riff(b"VP8L", &body)
    }

    fn webp_lossy(w: u16, h: u16) -> Vec<u8> {
        let mut body = vec![0x10, 0x02, 0x00, 0x9D, 0x01, 0x2A];
        body.extend(w.to_le_bytes());
        body.extend(h.to_le_bytes());
        riff(b"VP8 ", &body)
    }

    fn avif(major: &[u8], compatible: &[&[u8]], size: u32) -> Vec<u8> {
        let mut b = size.to_be_bytes().to_vec();
        b.extend(b"ftyp");
        b.extend(major);
        b.extend([0, 0, 0, 0]);
        for c in compatible {
            b.extend(*c);
        }
        b
    }

    fn ico(w: u8, h: u8) -> Vec<u8> {
        let mut b = vec![0, 0, 1, 0, 1, 0, w, h, 0, 0, 1, 0, 32, 0];
        b.extend(40u32.to_le_bytes());
        b.extend(22u32.to_le_bytes());
        b
    }

    /// Bytes, the kind and type they sniff as, and the size read from them.
    type Case = (Vec<u8>, ImageKind, &'static str, Option<(u32, u32)>);

    fn cases() -> Vec<Case> {
        vec![
            (png_1x1(), ImageKind::Png, "image/png", Some((1, 1))),
            (png(20000, 3), ImageKind::Png, "image/png", Some((20000, 3))),
            (png(20001, 3), ImageKind::Png, "image/png", None),
            (png(0, 3), ImageKind::Png, "image/png", None),
            (png(3, 20001), ImageKind::Png, "image/png", None),
            (png(3, 0), ImageKind::Png, "image/png", None),
            (jpeg(3, 2), ImageKind::Jpeg, "image/jpeg", Some((3, 2))),
            (jpeg(0, 2), ImageKind::Jpeg, "image/jpeg", None),
            (gif(5, 7), ImageKind::Gif, "image/gif", Some((5, 7))),
            (b"GIF87a".to_vec(), ImageKind::Gif, "image/gif", None),
            (
                webp_x(640, 480),
                ImageKind::Webp,
                "image/webp",
                Some((640, 480)),
            ),
            (
                webp_x(20000, 20000),
                ImageKind::Webp,
                "image/webp",
                Some((20000, 20000)),
            ),
            (
                webp_l(100, 50),
                ImageKind::Webp,
                "image/webp",
                Some((100, 50)),
            ),
            (
                webp_lossy(33, 44),
                ImageKind::Webp,
                "image/webp",
                Some((33, 44)),
            ),
            (riff(b"VP8Z", &[0; 20]), ImageKind::Webp, "image/webp", None),
            (
                avif(b"mif1", &[b"mif1", b"avif", b"miaf"], 28),
                ImageKind::Avif,
                "image/avif",
                None,
            ),
            (
                avif(b"avis", &[b"msf1"], 20),
                ImageKind::Avif,
                "image/avif",
                None,
            ),
            (
                avif(b"mif1", &[b"mif1", b"avif"], 20),
                ImageKind::None,
                "application/octet-stream",
                None,
            ),
            (
                avif(b"mif1", &[b"avif"], 0),
                ImageKind::Avif,
                "image/avif",
                None,
            ),
            (avif(b"avif", &[], 256), ImageKind::Avif, "image/avif", None),
            (ico(0, 32), ImageKind::Ico, "image/x-icon", Some((256, 32))),
            (ico(16, 0), ImageKind::Ico, "image/x-icon", Some((16, 256))),
            (
                b"<!doctype html><script>alert(1)</script>".to_vec(),
                ImageKind::None,
                "application/octet-stream",
                None,
            ),
            (
                Vec::new(),
                ImageKind::None,
                "application/octet-stream",
                None,
            ),
        ]
    }

    #[test]
    fn sniffs_kinds_types_and_sizes() {
        for (bytes, kind, mime_type, size) in &cases() {
            let got = image_kind(bytes);
            assert_eq!(got, *kind, "{:02x?}", &bytes[..bytes.len().min(16)]);
            assert_eq!(mime(got), *mime_type);
            assert_eq!(dimensions(bytes, got), *size, "{kind:?}");
        }
        assert_eq!(
            dimensions(&png_1x1(), ImageKind::Avif),
            None,
            "AVIF has no size reader"
        );
        assert_eq!(dimensions(&png_1x1(), ImageKind::None), None);
    }

    /// Bytes between SOI and a SOF0 of 7x9, and the size the walk finds.
    type Walk = (&'static [u8], Option<(u32, u32)>);

    #[test]
    fn jpeg_marker_walk() {
        let mut cut = jpeg(3, 2);
        cut[4] = 0x7F;
        assert_eq!(
            dimensions(&cut, ImageKind::Jpeg),
            None,
            "a segment longer than the buffer ends the scan"
        );
        let mut bad = jpeg(3, 2);
        bad.truncate(30);
        assert_eq!(
            dimensions(&bad, ImageKind::Jpeg),
            None,
            "a truncated SOF is no size"
        );
        let walks: [Walk; 9] = [
            (&[], Some((7, 9))),
            (&[0xFF, 0x01], Some((7, 9))),
            (&[0xFF, 0xD0], Some((7, 9))),
            (&[0xFF, 0xD7, 0xFF, 0xD8], Some((7, 9))),
            (&[0xFF, 0xC8, 0x00, 0x02], Some((7, 9))),
            (&[0xFF, 0xCC, 0x00, 0x03, 0x00], Some((7, 9))),
            (&[0xFF, 0xD9, 0x00, 0x02], None),
            (&[0xFF, 0xDA, 0x00, 0x02], None),
            (&[0x00], None),
        ];
        for (middle, size) in walks {
            assert_eq!(
                dimensions(&jpeg_with(middle), ImageKind::Jpeg),
                size,
                "{middle:02x?}"
            );
        }
        let sofs: Vec<u8> = (0xC0..=0xCF)
            .filter(|m| ![0xC4, 0xC8, 0xCC].contains(m))
            .collect();
        for m in sofs {
            let mut b = jpeg_with(&[]);
            b[3] = m;
            assert_eq!(dimensions(&b, ImageKind::Jpeg), Some((7, 9)), "SOF {m:02x}");
        }
        assert_eq!(dimensions(&[0xFF, 0xD8, 0xFF], ImageKind::Jpeg), None);
        assert_eq!(
            dimensions(&[0xFF, 0xD8, 0xFF, 0xE0, 0x00], ImageKind::Jpeg),
            None
        );
    }

    #[test]
    fn ico_needs_a_whole_first_entry() {
        let b = ico(16, 16);
        assert_eq!(dimensions(&b, ImageKind::Ico), Some((16, 16)));
        assert_eq!(dimensions(&b[..21], ImageKind::Ico), None);
        let mut empty = b.clone();
        empty[4] = 0;
        assert_eq!(
            dimensions(&empty, ImageKind::Ico),
            None,
            "an empty directory"
        );
        let mut many = b;
        many[5] = 1;
        assert_eq!(dimensions(&many, ImageKind::Ico), Some((16, 16)));
    }

    /// Every prefix of every sample, and noise, sniffs without panicking and never reports an out-of-range size.
    #[test]
    fn every_prefix_is_safe() {
        let ok = |s: Option<(u32, u32)>| {
            s.is_none_or(|(w, h)| (1..=MAX_SIDE).contains(&w) && (1..=MAX_SIDE).contains(&h))
        };
        let mut seed: u64 = 0x9E37_79B9_7F4A_7C15;
        let mut noise = Vec::new();
        for _ in 0..512 {
            seed = seed.wrapping_mul(6_364_136_223_846_793_005).wrapping_add(1);
            noise.push(u8::try_from(seed >> 56).unwrap());
        }
        for b in cases().iter().map(|c| c.0.clone()).chain([noise]) {
            for n in 0..=b.len() {
                let kind = image_kind(&b[..n]);
                assert!(KINDS.contains(&kind));
                assert!(KINDS.iter().all(|k| ok(dimensions(&b[..n], *k))));
            }
        }
    }

    /// The kind as the magic table states it, written independently of the sniffer.
    fn kind_oracle(s: &[u8]) -> ImageKind {
        let at = |i: usize, m: &[u8]| s.len() >= i + m.len() && &s[i..i + m.len()] == m;
        let brand = |i: usize| at(i, b"avif") || at(i, b"avis");
        let avif = at(4, b"ftyp") && {
            let size = usize::try_from(u32::from_be_bytes([s[0], s[1], s[2], s[3]])).unwrap();
            let end = if size == 0 || size >= s.len() {
                s.len()
            } else {
                size
            };
            brand(8) || (16..end).step_by(4).any(|i| i + 4 <= end && brand(i))
        };
        if at(0, &[0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
            ImageKind::Png
        } else if at(0, &[0xFF, 0xD8, 0xFF]) {
            ImageKind::Jpeg
        } else if at(0, b"GIF8") && s.len() >= 6 && (s[4] == b'7' || s[4] == b'9') && s[5] == b'a' {
            ImageKind::Gif
        } else if at(0, b"RIFF") && at(8, b"WEBP") {
            ImageKind::Webp
        } else if avif {
            ImageKind::Avif
        } else if at(0, &[0, 0, 1, 0]) {
            ImageKind::Ico
        } else {
            ImageKind::None
        }
    }

    /// Every byte value at every one of the first 24 positions of every sample, and every truncation of it.
    #[test]
    fn every_magic_byte_decides_the_kind() {
        for (sample, ..) in cases() {
            for at in 0..sample.len().min(24) {
                for v in 0..=u8::MAX {
                    let mut b = sample.clone();
                    b[at] = v;
                    assert_eq!(image_kind(&b), kind_oracle(&b), "{b:02x?}");
                    assert_eq!(
                        image_kind(&b[..at]),
                        kind_oracle(&b[..at]),
                        "{:02x?}",
                        &b[..at]
                    );
                }
            }
        }
    }
}
