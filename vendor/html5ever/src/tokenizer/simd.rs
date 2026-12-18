use std::sync::OnceLock;

use fearless_simd::{Level, Simd, dispatch, prelude::*};

static LEVEL: OnceLock<Level> = OnceLock::new();

#[inline(always)]
fn level() -> Level {
    *LEVEL.get_or_init(Level::new)
}

#[inline(always)]
pub(crate) fn mask_before(pos: usize) -> u64 {
    if pos == 0 {
        0
    } else {
        (1_u64 << pos) - 1
    }
}

#[inline(always)]
fn scan_data_block_64_simd<S: Simd>(simd: S, block: &[u8; 64]) -> (u64, u64) {
    let vlt = S::u8s::splat(simd, b'<');
    let vamp = S::u8s::splat(simd, b'&');
    let vcr = S::u8s::splat(simd, b'\r');
    let vnul = S::u8s::splat(simd, b'\0');
    let vnl = S::u8s::splat(simd, b'\n');
    let lanes = S::u8s::LEN;
    let mut structural = 0_u64;
    let mut newlines = 0_u64;
    let mut offset = 0;
    while offset < 64 {
        let v = S::u8s::from_slice(simd, &block[offset..offset + lanes]);
        let hit = (v.simd_eq(vlt) | v.simd_eq(vamp)) | (v.simd_eq(vcr) | v.simd_eq(vnul));
        let nl = v.simd_eq(vnl);
        if hit.any_true() {
            structural |= hit.to_bitmask() << offset;
        }
        if nl.any_true() {
            newlines |= nl.to_bitmask() << offset;
        }
        offset += lanes;
    }
    (structural, newlines)
}

pub(crate) fn scan_data_block_64(block: &[u8; 64]) -> (u64, u64) {
    dispatch!(level(), simd => scan_data_block_64_simd(simd, block))
}

#[inline(always)]
fn scan_quoted_attr_value_simd<S: Simd>(
    simd: S,
    bytes: &[u8],
    quote: u8,
) -> (usize, u64, bool) {
    let vq = S::u8s::splat(simd, quote);
    let vamp = S::u8s::splat(simd, b'&');
    let vcr = S::u8s::splat(simd, b'\r');
    let vnul = S::u8s::splat(simd, b'\0');
    let vnl = S::u8s::splat(simd, b'\n');
    let mut i = 0;
    let mut newlines = 0_u64;

    let mut chunks = bytes.chunks_exact(S::u8s::LEN);
    for chunk in &mut chunks {
        let v = S::u8s::from_slice(simd, chunk);
        let hit = (v.simd_eq(vq) | v.simd_eq(vamp)) | (v.simd_eq(vcr) | v.simd_eq(vnul));
        let nl = v.simd_eq(vnl);
        if (hit | nl).any_true() {
            if hit.any_true() {
                let mask = hit.to_bitmask();
                let pos = mask.trailing_zeros() as usize;
                if nl.any_true() {
                    newlines += u64::from((nl.to_bitmask() & mask_before(pos)).count_ones());
                }
                return (i + pos, newlines, chunk[pos] == quote);
            }
            newlines += u64::from(nl.to_bitmask().count_ones());
        }
        i += S::u8s::LEN;
    }

    for &byte in chunks.remainder() {
        if byte == quote {
            return (i, newlines, true);
        }
        if matches!(byte, b'&' | b'\r' | b'\0') {
            return (i, newlines, false);
        }
        if byte == b'\n' {
            newlines += 1;
        }
        i += 1;
    }

    (i, newlines, false)
}

pub(crate) fn scan_quoted_attr_value(bytes: &[u8], quote: u8) -> (usize, u64, bool) {
    if bytes.len() < 16 {
        let mut newlines = 0_u64;
        for (i, &byte) in bytes.iter().enumerate() {
            if byte == quote {
                return (i, newlines, true);
            }
            if matches!(byte, b'&' | b'\r' | b'\0') {
                return (i, newlines, false);
            }
            if byte == b'\n' {
                newlines += 1;
            }
        }
        return (bytes.len(), newlines, false);
    }
    dispatch!(level(), simd => scan_quoted_attr_value_simd(simd, bytes, quote))
}

#[inline(always)]
fn scan_until_2_simd<S: Simd>(simd: S, bytes: &[u8], a: u8, b: u8) -> (usize, u64) {
    let va = S::u8s::splat(simd, a);
    let vb = S::u8s::splat(simd, b);
    let vnl = S::u8s::splat(simd, b'\n');
    let mut i = 0;
    let mut newlines = 0_u64;

    let mut chunks = bytes.chunks_exact(S::u8s::LEN);
    for chunk in &mut chunks {
        let v = S::u8s::from_slice(simd, chunk);
        let hit = v.simd_eq(va) | v.simd_eq(vb);
        let nl = v.simd_eq(vnl);
        if (hit | nl).any_true() {
            if hit.any_true() {
                let pos = hit.to_bitmask().trailing_zeros() as usize;
                if nl.any_true() {
                    newlines += u64::from((nl.to_bitmask() & mask_before(pos)).count_ones());
                }
                return (i + pos, newlines);
            }
            newlines += u64::from(nl.to_bitmask().count_ones());
        }
        i += S::u8s::LEN;
    }

    for &byte in chunks.remainder() {
        if byte == a || byte == b {
            return (i, newlines);
        }
        if byte == b'\n' {
            newlines += 1;
        }
        i += 1;
    }

    (i, newlines)
}

#[inline(always)]
fn scan_until_3_simd<S: Simd>(simd: S, bytes: &[u8], a: u8, b: u8, c: u8) -> (usize, u64) {
    let va = S::u8s::splat(simd, a);
    let vb = S::u8s::splat(simd, b);
    let vc = S::u8s::splat(simd, c);
    let vnl = S::u8s::splat(simd, b'\n');
    let mut i = 0;
    let mut newlines = 0_u64;

    let mut chunks = bytes.chunks_exact(S::u8s::LEN);
    for chunk in &mut chunks {
        let v = S::u8s::from_slice(simd, chunk);
        let hit = v.simd_eq(va) | v.simd_eq(vb) | v.simd_eq(vc);
        let nl = v.simd_eq(vnl);
        if (hit | nl).any_true() {
            if hit.any_true() {
                let pos = hit.to_bitmask().trailing_zeros() as usize;
                if nl.any_true() {
                    newlines += u64::from((nl.to_bitmask() & mask_before(pos)).count_ones());
                }
                return (i + pos, newlines);
            }
            newlines += u64::from(nl.to_bitmask().count_ones());
        }
        i += S::u8s::LEN;
    }

    for &byte in chunks.remainder() {
        if byte == a || byte == b || byte == c {
            return (i, newlines);
        }
        if byte == b'\n' {
            newlines += 1;
        }
        i += 1;
    }

    (i, newlines)
}

#[inline(always)]
fn scan_until_4_simd<S: Simd>(
    simd: S,
    bytes: &[u8],
    a: u8,
    b: u8,
    c: u8,
    d: u8,
) -> (usize, u64) {
    let va = S::u8s::splat(simd, a);
    let vb = S::u8s::splat(simd, b);
    let vc = S::u8s::splat(simd, c);
    let vd = S::u8s::splat(simd, d);
    let vnl = S::u8s::splat(simd, b'\n');
    let mut i = 0;
    let mut newlines = 0_u64;

    let mut chunks = bytes.chunks_exact(S::u8s::LEN);
    for chunk in &mut chunks {
        let v = S::u8s::from_slice(simd, chunk);
        let hit = (v.simd_eq(va) | v.simd_eq(vb)) | (v.simd_eq(vc) | v.simd_eq(vd));
        let nl = v.simd_eq(vnl);
        if (hit | nl).any_true() {
            if hit.any_true() {
                let pos = hit.to_bitmask().trailing_zeros() as usize;
                if nl.any_true() {
                    newlines += u64::from((nl.to_bitmask() & mask_before(pos)).count_ones());
                }
                return (i + pos, newlines);
            }
            newlines += u64::from(nl.to_bitmask().count_ones());
        }
        i += S::u8s::LEN;
    }

    for &byte in chunks.remainder() {
        if byte == a || byte == b || byte == c || byte == d {
            return (i, newlines);
        }
        if byte == b'\n' {
            newlines += 1;
        }
        i += 1;
    }

    (i, newlines)
}

macro_rules! stop_table {
    ($pred:ident) => {{
        let mut table = [false; 256];
        let mut b = 0;
        while b < 256 {
            table[b] = $pred(b as u8);
            b += 1;
        }
        table
    }};
}

#[inline(always)]
const fn is_unquoted_attr_stop(byte: u8) -> bool {
    matches!(
        byte,
        b'\r' | b'\t' | b'\n' | b'\x0C' | b' ' | b'&' | b'>' | b'\0'
    )
}

const UNQUOTED_ATTR_STOP: [bool; 256] = stop_table!(is_unquoted_attr_stop);

#[inline(always)]
fn scan_unquoted_attr_simd<S: Simd>(simd: S, bytes: &[u8]) -> usize {
    let vr = S::u8s::splat(simd, b'\r');
    let vt = S::u8s::splat(simd, b'\t');
    let vn = S::u8s::splat(simd, b'\n');
    let vf = S::u8s::splat(simd, b'\x0C');
    let vsp = S::u8s::splat(simd, b' ');
    let vamp = S::u8s::splat(simd, b'&');
    let vgt = S::u8s::splat(simd, b'>');
    let vnul = S::u8s::splat(simd, b'\0');
    let mut i = 0;

    let mut chunks = bytes.chunks_exact(S::u8s::LEN);
    for chunk in &mut chunks {
        let v = S::u8s::from_slice(simd, chunk);
        let hit = (v.simd_eq(vr) | v.simd_eq(vt) | v.simd_eq(vn) | v.simd_eq(vf))
            | (v.simd_eq(vsp) | v.simd_eq(vamp) | v.simd_eq(vgt) | v.simd_eq(vnul));
        if hit.any_true() {
            return i + hit.to_bitmask().trailing_zeros() as usize;
        }
        i += S::u8s::LEN;
    }

    for &byte in chunks.remainder() {
        if UNQUOTED_ATTR_STOP[usize::from(byte)] {
            return i;
        }
        i += 1;
    }

    i
}

#[inline(always)]
const fn is_tag_name_stop(byte: u8) -> bool {
    matches!(
        byte,
        b'\t' | b'\n' | b'\x0C' | b'\r' | b' ' | b'/' | b'>' | b'\0' | b'A'..=b'Z'
    )
}

const TAG_NAME_STOP: [bool; 256] = stop_table!(is_tag_name_stop);

#[inline(always)]
fn scan_tag_name_simd<S: Simd>(simd: S, bytes: &[u8]) -> usize {
    let vt = S::u8s::splat(simd, b'\t');
    let vn = S::u8s::splat(simd, b'\n');
    let vf = S::u8s::splat(simd, b'\x0C');
    let vr = S::u8s::splat(simd, b'\r');
    let vsp = S::u8s::splat(simd, b' ');
    let vsl = S::u8s::splat(simd, b'/');
    let vgt = S::u8s::splat(simd, b'>');
    let vnul = S::u8s::splat(simd, b'\0');
    let va = S::u8s::splat(simd, b'A');
    let vz = S::u8s::splat(simd, b'Z');
    let mut i = 0;

    let mut chunks = bytes.chunks_exact(S::u8s::LEN);
    for chunk in &mut chunks {
        let v = S::u8s::from_slice(simd, chunk);
        let upper = v.simd_ge(va) & v.simd_le(vz);
        let hit = (v.simd_eq(vt) | v.simd_eq(vn) | v.simd_eq(vf) | v.simd_eq(vr))
            | (v.simd_eq(vsp) | v.simd_eq(vsl) | v.simd_eq(vgt) | v.simd_eq(vnul))
            | upper;
        if hit.any_true() {
            return i + hit.to_bitmask().trailing_zeros() as usize;
        }
        i += S::u8s::LEN;
    }

    for &byte in chunks.remainder() {
        if TAG_NAME_STOP[usize::from(byte)] {
            return i;
        }
        i += 1;
    }

    i
}

#[inline(always)]
const fn is_attr_name_stop(byte: u8) -> bool {
    matches!(
        byte,
        b'\t'
            | b'\n'
            | b'\x0C'
            | b'\r'
            | b' '
            | b'/'
            | b'>'
            | b'='
            | b'\0'
            | b'"'
            | b'\''
            | b'<'
            | b'A'..=b'Z'
    )
}

const ATTR_NAME_STOP: [bool; 256] = stop_table!(is_attr_name_stop);

#[inline(always)]
fn scan_attr_name_simd<S: Simd>(simd: S, bytes: &[u8]) -> usize {
    let vt = S::u8s::splat(simd, b'\t');
    let vn = S::u8s::splat(simd, b'\n');
    let vf = S::u8s::splat(simd, b'\x0C');
    let vr = S::u8s::splat(simd, b'\r');
    let vsp = S::u8s::splat(simd, b' ');
    let vsl = S::u8s::splat(simd, b'/');
    let vgt = S::u8s::splat(simd, b'>');
    let veq = S::u8s::splat(simd, b'=');
    let vnul = S::u8s::splat(simd, b'\0');
    let vdq = S::u8s::splat(simd, b'"');
    let vsq = S::u8s::splat(simd, b'\'');
    let vlt = S::u8s::splat(simd, b'<');
    let va = S::u8s::splat(simd, b'A');
    let vz = S::u8s::splat(simd, b'Z');
    let mut i = 0;

    let mut chunks = bytes.chunks_exact(S::u8s::LEN);
    for chunk in &mut chunks {
        let v = S::u8s::from_slice(simd, chunk);
        let upper = v.simd_ge(va) & v.simd_le(vz);
        let hit = (v.simd_eq(vt) | v.simd_eq(vn) | v.simd_eq(vf) | v.simd_eq(vr))
            | (v.simd_eq(vsp) | v.simd_eq(vsl) | v.simd_eq(vgt) | v.simd_eq(veq))
            | (v.simd_eq(vnul) | v.simd_eq(vdq) | v.simd_eq(vsq) | v.simd_eq(vlt))
            | upper;
        if hit.any_true() {
            return i + hit.to_bitmask().trailing_zeros() as usize;
        }
        i += S::u8s::LEN;
    }

    for &byte in chunks.remainder() {
        if ATTR_NAME_STOP[usize::from(byte)] {
            return i;
        }
        i += 1;
    }

    i
}

pub(crate) fn scan_until_2(bytes: &[u8], a: u8, b: u8) -> (usize, u64) {
    let Some(&first) = bytes.first() else {
        return (0, 0);
    };
    if first == a || first == b {
        return (0, 0);
    }
    if bytes.len() < 16 {
        let mut newlines = 0_u64;
        for (i, &byte) in bytes.iter().enumerate() {
            if byte == a || byte == b {
                return (i, newlines);
            }
            if byte == b'\n' {
                newlines += 1;
            }
        }
        return (bytes.len(), newlines);
    }
    dispatch!(level(), simd => scan_until_2_simd(simd, bytes, a, b))
}

pub(crate) fn scan_until_3(bytes: &[u8], a: u8, b: u8, c: u8) -> (usize, u64) {
    let Some(&first) = bytes.first() else {
        return (0, 0);
    };
    if first == a || first == b || first == c {
        return (0, 0);
    }
    if bytes.len() < 16 {
        let mut newlines = 0_u64;
        for (i, &byte) in bytes.iter().enumerate() {
            if byte == a || byte == b || byte == c {
                return (i, newlines);
            }
            if byte == b'\n' {
                newlines += 1;
            }
        }
        return (bytes.len(), newlines);
    }
    dispatch!(level(), simd => scan_until_3_simd(simd, bytes, a, b, c))
}

pub(crate) fn scan_until_4(bytes: &[u8], a: u8, b: u8, c: u8, d: u8) -> (usize, u64) {
    let Some(&first) = bytes.first() else {
        return (0, 0);
    };
    if first == a || first == b || first == c || first == d {
        return (0, 0);
    }
    if bytes.len() < 16 {
        let mut newlines = 0_u64;
        for (i, &byte) in bytes.iter().enumerate() {
            if byte == a || byte == b || byte == c || byte == d {
                return (i, newlines);
            }
            if byte == b'\n' {
                newlines += 1;
            }
        }
        return (bytes.len(), newlines);
    }
    dispatch!(level(), simd => scan_until_4_simd(simd, bytes, a, b, c, d))
}

pub(crate) fn scan_unquoted_attr(bytes: &[u8]) -> (usize, u64) {
    let prefix = bytes.len().min(8);
    for (i, &byte) in bytes[..prefix].iter().enumerate() {
        if UNQUOTED_ATTR_STOP[usize::from(byte)] {
            return (i, 0);
        }
    }
    let tail = &bytes[prefix..];
    if tail.len() < 16 {
        for (i, &byte) in tail.iter().enumerate() {
            if UNQUOTED_ATTR_STOP[usize::from(byte)] {
                return (prefix + i, 0);
            }
        }
        return (bytes.len(), 0);
    }
    (
        prefix + dispatch!(level(), simd => scan_unquoted_attr_simd(simd, tail)),
        0,
    )
}

pub(crate) fn scan_tag_name(bytes: &[u8]) -> usize {
    let prefix = bytes.len().min(8);
    for (i, &byte) in bytes[..prefix].iter().enumerate() {
        if TAG_NAME_STOP[usize::from(byte)] {
            return i;
        }
    }
    let tail = &bytes[prefix..];
    if tail.len() < 16 {
        for (i, &byte) in tail.iter().enumerate() {
            if TAG_NAME_STOP[usize::from(byte)] {
                return prefix + i;
            }
        }
        return bytes.len();
    }
    prefix + dispatch!(level(), simd => scan_tag_name_simd(simd, tail))
}

pub(crate) fn scan_attr_name(bytes: &[u8]) -> usize {
    let prefix = bytes.len().min(8);
    for (i, &byte) in bytes[..prefix].iter().enumerate() {
        if ATTR_NAME_STOP[usize::from(byte)] {
            return i;
        }
    }
    let tail = &bytes[prefix..];
    if tail.len() < 16 {
        for (i, &byte) in tail.iter().enumerate() {
            if ATTR_NAME_STOP[usize::from(byte)] {
                return prefix + i;
            }
        }
        return bytes.len();
    }
    prefix + dispatch!(level(), simd => scan_attr_name_simd(simd, tail))
}

#[cfg(test)]
mod tests {
    use super::scan_data_block_64;

    #[test]
    fn scan_data_block_64_matches_scalar_all_positions() {
        for target_byte in [b'<', b'&', b'\r', b'\0', b'\n'] {
            for pos in 0..64 {
                let mut block = [b'a'; 64];
                block[pos] = target_byte;
                let (structural, newlines) = scan_data_block_64(&block);
                let mut expected_struct = 0_u64;
                let mut expected_nl = 0_u64;
                for (i, &b) in block.iter().enumerate() {
                    if matches!(b, b'<' | b'&' | b'\r' | b'\0') {
                        expected_struct |= 1_u64 << i;
                    }
                    if b == b'\n' {
                        expected_nl |= 1_u64 << i;
                    }
                }
                assert_eq!(structural, expected_struct);
                assert_eq!(newlines, expected_nl);
            }
        }
    }
}
