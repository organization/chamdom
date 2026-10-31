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

pub fn character_reference(input: &str) -> Option<(usize, String)> {
    if input.starts_with('#') {
        return numeric_reference(input);
    }
    let mut matched = None;
    for (index, character) in input.char_indices() {
        let end = index + character.len_utf8();
        match html5ever::data::NAMED_ENTITIES.get(&input[..end]) {
            Some(&(0, _)) => {}
            Some(&(first, second)) => matched = Some((end, first, second)),
            None => break,
        }
    }
    let (end, first, second) = matched?;
    let value = [first, second]
        .into_iter()
        .filter(|code| *code != 0)
        .filter_map(char::from_u32)
        .collect();
    Some((input[..end].encode_utf16().count(), value))
}

fn numeric_reference(input: &str) -> Option<(usize, String)> {
    let hex = matches!(input.as_bytes().get(1), Some(b'x' | b'X'));
    let start = if hex { 2 } else { 1 };
    let length = input[start..]
        .bytes()
        .take_while(|byte| {
            if hex {
                byte.is_ascii_hexdigit()
            } else {
                byte.is_ascii_digit()
            }
        })
        .count();
    if length == 0 {
        return None;
    }
    let digits = &input[start..start + length];
    let mut end = start + length;
    if input[end..].starts_with(';') {
        end += 1;
    }
    let code = u32::from_str_radix(digits, if hex { 16 } else { 10 }).unwrap_or(u32::MAX);
    let character = match code {
        0 | 0xD800..=0xDFFF | 0x11_0000.. => '\u{FFFD}',
        0x80..=0x9F => html5ever::data::C1_REPLACEMENTS[(code - 0x80) as usize]
            .or_else(|| char::from_u32(code))?,
        _ => char::from_u32(code)?,
    };
    Some((end, character.to_string()))
}
