use std::sync::LazyLock;

use memchr_n::MemchrN;

const SIMD_MIN_LEN: usize = 8;
const NBSP: [u8; 2] = [0xC2, 0xA0];
const TEXT_SPECIALS: &[u8] = b"&<>\xC2";
const ATTRIBUTE_SPECIALS: &[u8] = b"&<>\"\xC2";

static TEXT: LazyLock<MemchrN> = LazyLock::new(|| MemchrN::new(TEXT_SPECIALS));
static ATTRIBUTE: LazyLock<MemchrN> = LazyLock::new(|| MemchrN::new(ATTRIBUTE_SPECIALS));

pub fn escape_text(out: &mut String, text: &str) {
    escape(out, text, TEXT_SPECIALS, &TEXT);
}

pub fn escape_attribute(out: &mut String, value: &str) {
    escape(out, value, ATTRIBUTE_SPECIALS, &ATTRIBUTE);
}

fn escape(out: &mut String, value: &str, specials: &[u8], finder: &MemchrN) {
    let bytes = value.as_bytes();
    let mut copied = 0;
    let mut replace = |index: usize| {
        let (entity, width) = match bytes[index] {
            b'&' => ("&amp;", 1),
            b'<' => ("&lt;", 1),
            b'>' => ("&gt;", 1),
            b'"' => ("&quot;", 1),
            _ if bytes[index..].starts_with(&NBSP) => ("&nbsp;", NBSP.len()),
            _ => return,
        };
        out.push_str(&value[copied..index]);
        out.push_str(entity);
        copied = index + width;
    };
    if bytes.len() < SIMD_MIN_LEN {
        bytes
            .iter()
            .enumerate()
            .filter(|(_, byte)| specials.contains(byte))
            .for_each(|(index, _)| replace(index));
    } else {
        finder.iter(bytes).for_each(&mut replace);
    }
    out.push_str(&value[copied..]);
}
