use std::borrow::Cow;

use fearless_simd::{Level, Simd, dispatch, f32x4, prelude::*, u8x16, u16x8, u32x4};

const RGBA_CHANNELS: usize = 4;

#[inline]
fn drain_bits(base: usize, mut bits: u64, on_match: &mut impl FnMut(usize)) {
    while bits != 0 {
        on_match(base + bits.trailing_zeros() as usize);
        bits &= bits - 1;
    }
}

#[inline]
fn find_next_in_4_simd<S: Simd>(simd: S, bytes: &[u8], set: [u8; 4]) -> Option<usize> {
    let v0 = S::u8s::splat(simd, set[0]);
    let v1 = S::u8s::splat(simd, set[1]);
    let v2 = S::u8s::splat(simd, set[2]);
    let v3 = S::u8s::splat(simd, set[3]);
    let mut offset = 0;

    let mut chunks = bytes.chunks_exact(S::u8s::LEN);
    for chunk in &mut chunks {
        let v = S::u8s::from_slice(simd, chunk);
        let hit = (v.simd_eq(v0) | v.simd_eq(v1)) | (v.simd_eq(v2) | v.simd_eq(v3));
        if hit.any_true() {
            return Some(offset + hit.to_bitmask().trailing_zeros() as usize);
        }
        offset += S::u8s::LEN;
    }

    chunks
        .remainder()
        .iter()
        .position(|byte| set.contains(byte))
        .map(|tail| offset + tail)
}

pub fn find_next_in_4(bytes: &[u8], set: [u8; 4]) -> Option<usize> {
    if bytes.len() < 8 {
        return bytes.iter().position(|byte| set.contains(byte));
    }
    dispatch!(Level::new(), simd => find_next_in_4_simd(simd, bytes, set))
}

#[inline]
fn find_next_in_5_simd<S: Simd>(simd: S, bytes: &[u8], set: [u8; 5]) -> Option<usize> {
    let v0 = S::u8s::splat(simd, set[0]);
    let v1 = S::u8s::splat(simd, set[1]);
    let v2 = S::u8s::splat(simd, set[2]);
    let v3 = S::u8s::splat(simd, set[3]);
    let v4 = S::u8s::splat(simd, set[4]);
    let mut offset = 0;

    let mut chunks = bytes.chunks_exact(S::u8s::LEN);
    for chunk in &mut chunks {
        let v = S::u8s::from_slice(simd, chunk);
        let hit = (v.simd_eq(v0) | v.simd_eq(v1)) | (v.simd_eq(v2) | v.simd_eq(v3)) | v.simd_eq(v4);
        if hit.any_true() {
            return Some(offset + hit.to_bitmask().trailing_zeros() as usize);
        }
        offset += S::u8s::LEN;
    }

    chunks
        .remainder()
        .iter()
        .position(|byte| set.contains(byte))
        .map(|tail| offset + tail)
}

pub fn find_next_in_5(bytes: &[u8], set: [u8; 5]) -> Option<usize> {
    if bytes.len() < 8 {
        return bytes.iter().position(|byte| set.contains(byte));
    }
    dispatch!(Level::new(), simd => find_next_in_5_simd(simd, bytes, set))
}

#[inline]
fn for_each_in_4_simd<S: Simd>(
    simd: S,
    bytes: &[u8],
    set: [u8; 4],
    on_match: &mut impl FnMut(usize),
) {
    let v0 = S::u8s::splat(simd, set[0]);
    let v1 = S::u8s::splat(simd, set[1]);
    let v2 = S::u8s::splat(simd, set[2]);
    let v3 = S::u8s::splat(simd, set[3]);
    let stride = S::u8s::LEN;
    let mut offset = 0;

    let match_chunk = |v: S::u8s| (v.simd_eq(v0) | v.simd_eq(v1)) | (v.simd_eq(v2) | v.simd_eq(v3));

    let mut pairs = bytes.chunks_exact(stride * 2);
    for pair in &mut pairs {
        let hit0 = match_chunk(S::u8s::from_slice(simd, &pair[..stride]));
        let hit1 = match_chunk(S::u8s::from_slice(simd, &pair[stride..]));
        if (hit0 | hit1).any_true() {
            if hit0.any_true() {
                drain_bits(offset, hit0.to_bitmask(), on_match);
            }
            if hit1.any_true() {
                drain_bits(offset + stride, hit1.to_bitmask(), on_match);
            }
        }
        offset += stride * 2;
    }

    let mut rem = pairs.remainder();
    if rem.len() >= stride {
        let (head, tail) = rem.split_at(stride);
        let hit = match_chunk(S::u8s::from_slice(simd, head));
        if hit.any_true() {
            drain_bits(offset, hit.to_bitmask(), on_match);
        }
        offset += stride;
        rem = tail;
    }

    for (idx, byte) in rem.iter().enumerate() {
        if set.contains(byte) {
            on_match(offset + idx);
        }
    }
}

pub fn for_each_in_4(bytes: &[u8], set: [u8; 4], mut on_match: impl FnMut(usize)) {
    if bytes.len() < 16 {
        for (idx, byte) in bytes.iter().enumerate() {
            if set.contains(byte) {
                on_match(idx);
            }
        }
        return;
    }
    dispatch!(Level::new(), simd => for_each_in_4_simd(simd, bytes, set, &mut on_match));
}

#[inline]
fn for_each_in_5_simd<S: Simd>(
    simd: S,
    bytes: &[u8],
    set: [u8; 5],
    on_match: &mut impl FnMut(usize),
) {
    let v0 = S::u8s::splat(simd, set[0]);
    let v1 = S::u8s::splat(simd, set[1]);
    let v2 = S::u8s::splat(simd, set[2]);
    let v3 = S::u8s::splat(simd, set[3]);
    let v4 = S::u8s::splat(simd, set[4]);
    let stride = S::u8s::LEN;
    let mut offset = 0;

    let match_chunk = |v: S::u8s| {
        (v.simd_eq(v0) | v.simd_eq(v1)) | (v.simd_eq(v2) | v.simd_eq(v3)) | v.simd_eq(v4)
    };

    let mut pairs = bytes.chunks_exact(stride * 2);
    for pair in &mut pairs {
        let hit0 = match_chunk(S::u8s::from_slice(simd, &pair[..stride]));
        let hit1 = match_chunk(S::u8s::from_slice(simd, &pair[stride..]));
        if (hit0 | hit1).any_true() {
            if hit0.any_true() {
                drain_bits(offset, hit0.to_bitmask(), on_match);
            }
            if hit1.any_true() {
                drain_bits(offset + stride, hit1.to_bitmask(), on_match);
            }
        }
        offset += stride * 2;
    }

    let mut rem = pairs.remainder();
    if rem.len() >= stride {
        let (head, tail) = rem.split_at(stride);
        let hit = match_chunk(S::u8s::from_slice(simd, head));
        if hit.any_true() {
            drain_bits(offset, hit.to_bitmask(), on_match);
        }
        offset += stride;
        rem = tail;
    }

    for (idx, byte) in rem.iter().enumerate() {
        if set.contains(byte) {
            on_match(offset + idx);
        }
    }
}

pub fn for_each_in_5(bytes: &[u8], set: [u8; 5], mut on_match: impl FnMut(usize)) {
    if bytes.len() < 16 {
        for (idx, byte) in bytes.iter().enumerate() {
            if set.contains(byte) {
                on_match(idx);
            }
        }
        return;
    }
    dispatch!(Level::new(), simd => for_each_in_5_simd(simd, bytes, set, &mut on_match));
}

#[inline]
fn split_ascii_whitespace_simd<'a, S: Simd>(
    simd: S,
    input: &'a str,
    on_token: &mut impl FnMut(&'a str),
) {
    let vsp = S::u8s::splat(simd, b' ');
    let vn = S::u8s::splat(simd, b'\n');
    let vt = S::u8s::splat(simd, b'\t');
    let vr = S::u8s::splat(simd, b'\r');
    let vf = S::u8s::splat(simd, b'\x0C');
    let stride = S::u8s::LEN;
    let valid_mask = if stride == 64 {
        u64::MAX
    } else {
        (1_u64 << stride) - 1
    };

    let mut token_start: Option<usize> = None;
    let mut offset = 0_usize;
    let mut chunks = input.as_bytes().chunks_exact(stride);

    for chunk in &mut chunks {
        let v = S::u8s::from_slice(simd, chunk);
        let ws = (v.simd_eq(vsp) | v.simd_eq(vn)) | (v.simd_eq(vt) | v.simd_eq(vr)) | v.simd_eq(vf);
        if !ws.any_true() {
            if token_start.is_none() {
                token_start = Some(offset);
            }
            offset += stride;
            continue;
        }

        let ws_bits = ws.to_bitmask() & valid_mask;
        if ws_bits == valid_mask {
            if let Some(start) = token_start.take() {
                on_token(&input[start..offset]);
            }
            offset += stride;
            continue;
        }

        let mut pos = 0_usize;
        while pos < stride {
            if let Some(start) = token_start {
                let rem_ws = ws_bits >> pos;
                if rem_ws == 0 {
                    break;
                }
                let ws_pos = pos + rem_ws.trailing_zeros() as usize;
                on_token(&input[start..offset + ws_pos]);
                token_start = None;
                pos = ws_pos + 1;
            } else {
                let rem_non_ws = (!ws_bits & valid_mask) >> pos;
                if rem_non_ws == 0 {
                    break;
                }
                let tok_pos = pos + rem_non_ws.trailing_zeros() as usize;
                token_start = Some(offset + tok_pos);
                pos = tok_pos + 1;
            }
        }
        offset += stride;
    }

    for (idx, &byte) in chunks.remainder().iter().enumerate() {
        if byte.is_ascii_whitespace() {
            if let Some(start) = token_start.take() {
                on_token(&input[start..offset + idx]);
            }
        } else if token_start.is_none() {
            token_start = Some(offset + idx);
        }
    }
    if let Some(start) = token_start {
        on_token(&input[start..]);
    }
}

pub fn split_ascii_whitespace<'a>(input: &'a str, mut on_token: impl FnMut(&'a str)) {
    if input.len() < 16 {
        input.split_ascii_whitespace().for_each(on_token);
        return;
    }
    dispatch!(Level::new(), simd => split_ascii_whitespace_simd(simd, input, &mut on_token));
}

#[inline]
fn count_byte_simd<S: Simd>(simd: S, bytes: &[u8], needle: u8) -> usize {
    let target = S::u8s::splat(simd, needle);
    let one = S::u8s::splat(simd, 1);
    let zero = S::u8s::splat(simd, 0);
    let mut total = 0_usize;

    let mut chunks = bytes.chunks_exact(S::u8s::LEN);
    'outer: loop {
        let mut acc = zero;
        for _ in 0..255_usize {
            let Some(chunk) = chunks.next() else {
                total += acc
                    .as_slice()
                    .iter()
                    .map(|&b| usize::from(b))
                    .sum::<usize>();
                break 'outer;
            };
            acc += S::u8s::from_slice(simd, chunk)
                .simd_eq(target)
                .select(one, zero);
        }
        total += acc
            .as_slice()
            .iter()
            .map(|&b| usize::from(b))
            .sum::<usize>();
    }

    total
        + chunks
            .remainder()
            .iter()
            .fold(0_usize, |acc, &byte| acc + usize::from(byte == needle))
}

pub fn count_byte(bytes: &[u8], needle: u8) -> usize {
    if bytes.len() < 16 {
        return bytes
            .iter()
            .fold(0_usize, |acc, &byte| acc + usize::from(byte == needle));
    }
    dispatch!(Level::new(), simd => count_byte_simd(simd, bytes, needle))
}

#[inline]
fn has_ascii_uppercase_simd<S: Simd>(simd: S, bytes: &[u8]) -> bool {
    let upper_a = S::u8s::splat(simd, b'A');
    let upper_z = S::u8s::splat(simd, b'Z');

    let mut chunks = bytes.chunks_exact(S::u8s::LEN);
    for chunk in &mut chunks {
        let v = S::u8s::from_slice(simd, chunk);
        if (v.simd_ge(upper_a) & v.simd_le(upper_z)).any_true() {
            return true;
        }
    }

    chunks.remainder().iter().any(u8::is_ascii_uppercase)
}

pub fn has_ascii_uppercase(bytes: &[u8]) -> bool {
    if bytes.len() < 16 {
        return bytes.iter().any(u8::is_ascii_uppercase);
    }
    dispatch!(Level::new(), simd => has_ascii_uppercase_simd(simd, bytes))
}

pub fn ascii_lowercase_cow(value: &str) -> Cow<'_, str> {
    if has_ascii_uppercase(value.as_bytes()) {
        Cow::Owned(value.to_ascii_lowercase())
    } else {
        Cow::Borrowed(value)
    }
}

#[inline]
fn contains_forbidden_name_byte_simd<S: Simd>(simd: S, bytes: &[u8], include_eq: bool) -> bool {
    let vt = S::u8s::splat(simd, b'\t');
    let vn = S::u8s::splat(simd, b'\n');
    let vf = S::u8s::splat(simd, b'\x0C');
    let vr = S::u8s::splat(simd, b'\r');
    let vsp = S::u8s::splat(simd, b' ');
    let vnul = S::u8s::splat(simd, b'\0');
    let vsl = S::u8s::splat(simd, b'/');
    let vgt = S::u8s::splat(simd, b'>');
    let extra = S::u8s::splat(simd, if include_eq { b'=' } else { b'>' });

    let mut chunks = bytes.chunks_exact(S::u8s::LEN);
    for chunk in &mut chunks {
        let v = S::u8s::from_slice(simd, chunk);
        let hit = (v.simd_eq(vt) | v.simd_eq(vn) | v.simd_eq(vf) | v.simd_eq(vr))
            | (v.simd_eq(vsp) | v.simd_eq(vnul) | v.simd_eq(vsl) | v.simd_eq(vgt))
            | v.simd_eq(extra);
        if hit.any_true() {
            return true;
        }
    }

    chunks.remainder().iter().any(|&byte| {
        byte.is_ascii_whitespace()
            || matches!(byte, b'\0' | b'/' | b'>')
            || (include_eq && byte == b'=')
    })
}

pub fn contains_forbidden_name_byte(bytes: &[u8], include_eq: bool) -> bool {
    if bytes.len() < 16 {
        return bytes.iter().any(|&byte| {
            byte.is_ascii_whitespace()
                || matches!(byte, b'\0' | b'/' | b'>')
                || (include_eq && byte == b'=')
        });
    }
    dispatch!(Level::new(), simd => contains_forbidden_name_byte_simd(simd, bytes, include_eq))
}

#[inline]
fn contains_forbidden_doctype_byte_simd<S: Simd>(simd: S, bytes: &[u8]) -> bool {
    let vt = S::u8s::splat(simd, b'\t');
    let vn = S::u8s::splat(simd, b'\n');
    let vf = S::u8s::splat(simd, b'\x0C');
    let vr = S::u8s::splat(simd, b'\r');
    let vsp = S::u8s::splat(simd, b' ');
    let vnul = S::u8s::splat(simd, b'\0');
    let vgt = S::u8s::splat(simd, b'>');

    let mut chunks = bytes.chunks_exact(S::u8s::LEN);
    for chunk in &mut chunks {
        let v = S::u8s::from_slice(simd, chunk);
        let hit = (v.simd_eq(vt) | v.simd_eq(vn) | v.simd_eq(vf) | v.simd_eq(vr))
            | (v.simd_eq(vsp) | v.simd_eq(vnul) | v.simd_eq(vgt));
        if hit.any_true() {
            return true;
        }
    }

    chunks
        .remainder()
        .iter()
        .any(|&byte| byte.is_ascii_whitespace() || matches!(byte, b'\0' | b'>'))
}

pub fn contains_forbidden_doctype_byte(bytes: &[u8]) -> bool {
    if bytes.len() < 16 {
        return bytes
            .iter()
            .any(|&byte| byte.is_ascii_whitespace() || matches!(byte, b'\0' | b'>'));
    }
    dispatch!(Level::new(), simd => contains_forbidden_doctype_byte_simd(simd, bytes))
}

#[inline]
fn premultiply_u16<S: Simd>(simd: S, channel: u16x8<S>, alpha: u16x8<S>) -> u16x8<S> {
    let c128 = u16x8::splat(simd, 128);
    let temp = channel * alpha + c128;
    (temp + (temp >> 8)) >> 8
}

#[inline]
fn premultiply_rgba8_scalar_tail(src: &[u8], dst: &mut [u8]) {
    let (src_pxs, _) = src.as_chunks::<RGBA_CHANNELS>();
    let (dst_pxs, _) = dst.as_chunks_mut::<RGBA_CHANNELS>();
    for (src_px, dst_px) in src_pxs.iter().zip(dst_pxs) {
        let alpha = u32::from(src_px[3]);
        let scale = |c: u8| u8::try_from((u32::from(c) * alpha + 127) / 255).unwrap_or(u8::MAX);
        dst_px[0] = scale(src_px[0]);
        dst_px[1] = scale(src_px[1]);
        dst_px[2] = scale(src_px[2]);
        dst_px[3] = src_px[3];
    }
}

#[inline]
fn premultiply_rgba8_bytes_simd<S: Simd>(simd: S, src: &[u8], dst: &mut [u8]) {
    const STRIDE: usize = 16 * RGBA_CHANNELS;
    let (src_chunks, src_rem) = src.as_chunks::<STRIDE>();
    let (dst_chunks, dst_rem) = dst.as_chunks_mut::<STRIDE>();

    for (src_chunk, dst_chunk) in src_chunks.iter().zip(dst_chunks) {
        let [r, g, b, a] = u8x16::load_four_interleaved(simd, src_chunk);
        let (a_lo, a_hi) = a.widen();
        let (r_lo, r_hi) = r.widen();
        let (g_lo, g_hi) = g.widen();
        let (b_lo, b_hi) = b.widen();

        let r_out = premultiply_u16(simd, r_lo, a_lo).narrow(premultiply_u16(simd, r_hi, a_hi));
        let g_out = premultiply_u16(simd, g_lo, a_lo).narrow(premultiply_u16(simd, g_hi, a_hi));
        let b_out = premultiply_u16(simd, b_lo, a_lo).narrow(premultiply_u16(simd, b_hi, a_hi));

        u8x16::store_four_interleaved([r_out, g_out, b_out, a], dst_chunk);
    }

    premultiply_rgba8_scalar_tail(src_rem, dst_rem);
}

pub fn premultiply_rgba8_bytes(src: &[u8], dst: &mut [u8]) {
    assert_eq!(src.len(), dst.len());
    assert_eq!(src.len() % RGBA_CHANNELS, 0);
    if src.len() < 64 {
        premultiply_rgba8_scalar_tail(src, dst);
        return;
    }
    dispatch!(Level::new(), simd => premultiply_rgba8_bytes_simd(simd, src, dst));
}

#[inline]
fn unpremultiply_quarter_rgb<S: Simd>(
    simd: S,
    r: u32x4<S>,
    g: u32x4<S>,
    b: u32x4<S>,
    alpha: u32x4<S>,
) -> [u32x4<S>; 3] {
    let alpha_scale = u32x4::splat(simd, 255);
    let max_channel = f32x4::splat(simd, 255.0);
    let zero_u32 = u32x4::splat(simd, 0);
    let nonzero = !alpha.simd_eq(zero_u32);
    let half_a = alpha >> 1;
    let den = nonzero.select(alpha, alpha_scale).to_float::<f32x4<S>>();

    let scale = |channel: u32x4<S>| {
        let num = (channel * alpha_scale + half_a).to_float::<f32x4<S>>();
        let q = (num / den)
            .floor()
            .min(max_channel)
            .to_int_precise::<u32x4<S>>();
        nonzero.select(q, zero_u32)
    };

    [scale(r), scale(g), scale(b)]
}

#[inline]
fn unpremultiply_rgba8_scalar_tail(src: &[u8], dst: &mut [u8]) {
    let (src_pxs, _) = src.as_chunks::<RGBA_CHANNELS>();
    let (dst_pxs, _) = dst.as_chunks_mut::<RGBA_CHANNELS>();
    for (src_px, dst_px) in src_pxs.iter().zip(dst_pxs) {
        let alpha = u32::from(src_px[3]);
        let scale = |c: u8| {
            (u32::from(c) * 255 + alpha / 2)
                .checked_div(alpha)
                .map_or(0, |value| u8::try_from(value).unwrap_or(u8::MAX))
        };
        dst_px[0] = scale(src_px[0]);
        dst_px[1] = scale(src_px[1]);
        dst_px[2] = scale(src_px[2]);
        dst_px[3] = src_px[3];
    }
}

#[inline]
fn unpremultiply_rgba8_bytes_simd<S: Simd>(simd: S, src: &[u8], dst: &mut [u8]) {
    const STRIDE: usize = 16 * RGBA_CHANNELS;
    let (src_chunks, src_rem) = src.as_chunks::<STRIDE>();
    let (dst_chunks, dst_rem) = dst.as_chunks_mut::<STRIDE>();

    for (src_chunk, dst_chunk) in src_chunks.iter().zip(dst_chunks) {
        let [r, g, b, a] = u8x16::load_four_interleaved(simd, src_chunk);
        let (a_lo, a_hi) = a.widen();
        let (a0, a1) = a_lo.widen();
        let (a2, a3) = a_hi.widen();

        let (r_lo, r_hi) = r.widen();
        let (r0, r1) = r_lo.widen();
        let (r2, r3) = r_hi.widen();

        let (g_lo, g_hi) = g.widen();
        let (g0, g1) = g_lo.widen();
        let (g2, g3) = g_hi.widen();

        let (b_lo, b_hi) = b.widen();
        let (b0, b1) = b_lo.widen();
        let (b2, b3) = b_hi.widen();

        let [ur0, ug0, ub0] = unpremultiply_quarter_rgb(simd, r0, g0, b0, a0);
        let [ur1, ug1, ub1] = unpremultiply_quarter_rgb(simd, r1, g1, b1, a1);
        let [ur2, ug2, ub2] = unpremultiply_quarter_rgb(simd, r2, g2, b2, a2);
        let [ur3, ug3, ub3] = unpremultiply_quarter_rgb(simd, r3, g3, b3, a3);

        let r_out = ur0.narrow(ur1).narrow(ur2.narrow(ur3));
        let g_out = ug0.narrow(ug1).narrow(ug2.narrow(ug3));
        let b_out = ub0.narrow(ub1).narrow(ub2.narrow(ub3));

        u8x16::store_four_interleaved([r_out, g_out, b_out, a], dst_chunk);
    }

    unpremultiply_rgba8_scalar_tail(src_rem, dst_rem);
}

pub fn unpremultiply_rgba8_bytes(src: &[u8], dst: &mut [u8]) {
    assert_eq!(src.len(), dst.len());
    assert_eq!(src.len() % RGBA_CHANNELS, 0);
    if src.len() < 64 {
        unpremultiply_rgba8_scalar_tail(src, dst);
        return;
    }
    dispatch!(Level::new(), simd => unpremultiply_rgba8_bytes_simd(simd, src, dst));
}

#[inline]
fn premultiply_rgba_f32_simd<S: Simd>(simd: S, src: &[f32], dst: &mut [f32]) {
    const STRIDE: usize = 4 * RGBA_CHANNELS;
    let (src_chunks, src_rem) = src.as_chunks::<STRIDE>();
    let (dst_chunks, dst_rem) = dst.as_chunks_mut::<STRIDE>();

    for (src_chunk, dst_chunk) in src_chunks.iter().zip(dst_chunks) {
        let [r, g, b, a] = f32x4::load_four_interleaved(simd, src_chunk);
        f32x4::store_four_interleaved([r * a, g * a, b * a, a], dst_chunk);
    }

    let (src_pxs, _) = src_rem.as_chunks::<RGBA_CHANNELS>();
    let (dst_pxs, _) = dst_rem.as_chunks_mut::<RGBA_CHANNELS>();
    for (src_px, dst_px) in src_pxs.iter().zip(dst_pxs) {
        let a = src_px[3];
        dst_px[0] = src_px[0] * a;
        dst_px[1] = src_px[1] * a;
        dst_px[2] = src_px[2] * a;
        dst_px[3] = a;
    }
}

pub fn premultiply_rgba_f32(src: &[f32], dst: &mut [f32]) {
    assert_eq!(src.len(), dst.len());
    assert_eq!(src.len() % RGBA_CHANNELS, 0);
    if src.len() < 16 {
        let (src_pxs, _) = src.as_chunks::<RGBA_CHANNELS>();
        let (dst_pxs, _) = dst.as_chunks_mut::<RGBA_CHANNELS>();
        for (src_px, dst_px) in src_pxs.iter().zip(dst_pxs) {
            let a = src_px[3];
            dst_px[0] = src_px[0] * a;
            dst_px[1] = src_px[1] * a;
            dst_px[2] = src_px[2] * a;
            dst_px[3] = a;
        }
        return;
    }
    dispatch!(Level::new(), simd => premultiply_rgba_f32_simd(simd, src, dst));
}

#[inline]
fn unpremultiply_rgba_f32_simd<S: Simd>(simd: S, src: &[f32], dst: &mut [f32]) {
    const STRIDE: usize = 4 * RGBA_CHANNELS;
    let zero = f32x4::splat(simd, 0.0);
    let one = f32x4::splat(simd, 1.0);
    let (src_chunks, src_rem) = src.as_chunks::<STRIDE>();
    let (dst_chunks, dst_rem) = dst.as_chunks_mut::<STRIDE>();

    for (src_chunk, dst_chunk) in src_chunks.iter().zip(dst_chunks) {
        let [r, g, b, a] = f32x4::load_four_interleaved(simd, src_chunk);
        let is_zero = a.simd_eq(zero);
        let denom = is_zero.select(one, a);
        let r_out = is_zero.select(zero, r / denom);
        let g_out = is_zero.select(zero, g / denom);
        let b_out = is_zero.select(zero, b / denom);
        f32x4::store_four_interleaved([r_out, g_out, b_out, a], dst_chunk);
    }

    let (src_pxs, _) = src_rem.as_chunks::<RGBA_CHANNELS>();
    let (dst_pxs, _) = dst_rem.as_chunks_mut::<RGBA_CHANNELS>();
    for (src_px, dst_px) in src_pxs.iter().zip(dst_pxs) {
        let a = src_px[3];
        if a == 0.0 {
            dst_px.fill(0.0);
        } else {
            dst_px[0] = src_px[0] / a;
            dst_px[1] = src_px[1] / a;
            dst_px[2] = src_px[2] / a;
            dst_px[3] = a;
        }
    }
}

pub fn unpremultiply_rgba_f32(src: &[f32], dst: &mut [f32]) {
    assert_eq!(src.len(), dst.len());
    assert_eq!(src.len() % RGBA_CHANNELS, 0);
    if src.len() < 16 {
        let (src_pxs, _) = src.as_chunks::<RGBA_CHANNELS>();
        let (dst_pxs, _) = dst.as_chunks_mut::<RGBA_CHANNELS>();
        for (src_px, dst_px) in src_pxs.iter().zip(dst_pxs) {
            let a = src_px[3];
            if a == 0.0 {
                dst_px.fill(0.0);
            } else {
                dst_px[0] = src_px[0] / a;
                dst_px[1] = src_px[1] / a;
                dst_px[2] = src_px[2] / a;
                dst_px[3] = a;
            }
        }
        return;
    }
    dispatch!(Level::new(), simd => unpremultiply_rgba_f32_simd(simd, src, dst));
}

#[inline]
fn u8_to_f32_norm_simd<S: Simd>(simd: S, src: &[u8], dst: &mut [f32]) {
    let scale = S::f32s::splat(simd, 255.0);
    let f_len = S::f32s::LEN;
    let mut src_chunks = src.chunks_exact(S::u8s::LEN);
    let mut dst_chunks = dst.chunks_exact_mut(S::u8s::LEN);

    for (src_chunk, dst_chunk) in src_chunks.by_ref().zip(dst_chunks.by_ref()) {
        let v = S::u8s::from_slice(simd, src_chunk);
        let (lo16, hi16) = v.widen();
        let (q0, q1) = lo16.widen();
        let (q2, q3) = hi16.widen();
        (q0.to_float::<S::f32s>() / scale).store_slice(&mut dst_chunk[..f_len]);
        (q1.to_float::<S::f32s>() / scale).store_slice(&mut dst_chunk[f_len..2 * f_len]);
        (q2.to_float::<S::f32s>() / scale).store_slice(&mut dst_chunk[2 * f_len..3 * f_len]);
        (q3.to_float::<S::f32s>() / scale).store_slice(&mut dst_chunk[3 * f_len..]);
    }

    for (&s, d) in src_chunks
        .remainder()
        .iter()
        .zip(dst_chunks.into_remainder())
    {
        *d = f32::from(s) / 255.0;
    }
}

pub fn u8_to_f32_norm(src: &[u8], dst: &mut [f32]) {
    assert_eq!(src.len(), dst.len());
    if src.len() < 16 {
        for (&s, d) in src.iter().zip(dst) {
            *d = f32::from(s) / 255.0;
        }
        return;
    }
    dispatch!(Level::new(), simd => u8_to_f32_norm_simd(simd, src, dst));
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
#[inline]
fn f32_to_u8_clamped_simd<S: Simd>(simd: S, src: &[f32], dst: &mut [u8]) {
    let zero = S::f32s::splat(simd, 0.0);
    let one = S::f32s::splat(simd, 1.0);
    let scale = S::f32s::splat(simd, 255.0);
    let f_len = S::f32s::LEN;

    let mut src_chunks = src.chunks_exact(S::u8s::LEN);
    let mut dst_chunks = dst.chunks_exact_mut(S::u8s::LEN);

    let convert_lane = |slice: &[f32]| -> S::u32s {
        let v = S::f32s::from_slice(simd, slice);
        let clamped = v.simd_ge(zero).select(v, zero).min(one);
        (clamped * scale).round().to_int_precise::<S::u32s>()
    };

    for (src_chunk, dst_chunk) in src_chunks.by_ref().zip(dst_chunks.by_ref()) {
        let q0 = convert_lane(&src_chunk[..f_len]);
        let q1 = convert_lane(&src_chunk[f_len..2 * f_len]);
        let q2 = convert_lane(&src_chunk[2 * f_len..3 * f_len]);
        let q3 = convert_lane(&src_chunk[3 * f_len..]);
        let packed = q0.narrow(q1).narrow(q2.narrow(q3));
        packed.store_slice(dst_chunk);
    }

    for (&s, d) in src_chunks
        .remainder()
        .iter()
        .zip(dst_chunks.into_remainder())
    {
        *d = (s.clamp(0.0, 1.0) * 255.0).round() as u8;
    }
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub fn f32_to_u8_clamped(src: &[f32], dst: &mut [u8]) {
    assert_eq!(src.len(), dst.len());
    if src.len() < 16 {
        for (&s, d) in src.iter().zip(dst) {
            *d = (s.clamp(0.0, 1.0) * 255.0).round() as u8;
        }
        return;
    }
    dispatch!(Level::new(), simd => f32_to_u8_clamped_simd(simd, src, dst));
}

#[inline]
fn u16_to_f32_norm_simd<S: Simd>(simd: S, src: &[u16], dst: &mut [f32]) {
    let scale = S::f32s::splat(simd, 65535.0);
    let f_len = S::f32s::LEN;
    let mut src_chunks = src.chunks_exact(S::u16s::LEN);
    let mut dst_chunks = dst.chunks_exact_mut(S::u16s::LEN);

    for (src_chunk, dst_chunk) in src_chunks.by_ref().zip(dst_chunks.by_ref()) {
        let v = S::u16s::from_slice(simd, src_chunk);
        let (lo, hi) = v.widen();
        (lo.to_float::<S::f32s>() / scale).store_slice(&mut dst_chunk[..f_len]);
        (hi.to_float::<S::f32s>() / scale).store_slice(&mut dst_chunk[f_len..]);
    }

    for (&s, d) in src_chunks
        .remainder()
        .iter()
        .zip(dst_chunks.into_remainder())
    {
        *d = f32::from(s) / 65535.0;
    }
}

pub fn u16_to_f32_norm(src: &[u16], dst: &mut [f32]) {
    assert_eq!(src.len(), dst.len());
    if src.len() < 16 {
        for (&s, d) in src.iter().zip(dst) {
            *d = f32::from(s) / 65535.0;
        }
        return;
    }
    dispatch!(Level::new(), simd => u16_to_f32_norm_simd(simd, src, dst));
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
#[inline]
fn f32_to_u16_be_simd<S: Simd>(simd: S, src: &[f32], dst: &mut [u8]) {
    let zero = S::f32s::splat(simd, 0.0);
    let one = S::f32s::splat(simd, 1.0);
    let scale = S::f32s::splat(simd, 65535.0);
    let f_len = S::f32s::LEN;

    let mut src_chunks = src.chunks_exact(S::u16s::LEN);
    let mut dst_chunks = dst.chunks_exact_mut(S::u16s::LEN * 2);

    for (src_chunk, dst_chunk) in src_chunks.by_ref().zip(dst_chunks.by_ref()) {
        let v0 = S::f32s::from_slice(simd, &src_chunk[..f_len]);
        let v1 = S::f32s::from_slice(simd, &src_chunk[f_len..]);
        let c0 = v0.simd_ge(zero).select(v0, zero).min(one);
        let c1 = v1.simd_ge(zero).select(v1, zero).min(one);
        let q0 = (c0 * scale).round().to_int_precise::<S::u32s>();
        let q1 = (c1 * scale).round().to_int_precise::<S::u32s>();
        let packed = q0.narrow(q1);
        let swapped = ((packed & 0x00ff) << 8) | (packed >> 8);
        swapped.to_bytes().store_slice(dst_chunk);
    }

    let (tail_dst, _) = dst_chunks.into_remainder().as_chunks_mut::<2>();
    for (&s, d) in src_chunks.remainder().iter().zip(tail_dst) {
        let value = (s.clamp(0.0, 1.0) * 65535.0).round() as u16;
        d.copy_from_slice(&value.to_be_bytes());
    }
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub fn f32_to_u16_be(src: &[f32], dst: &mut [u8]) {
    assert_eq!(src.len() * 2, dst.len());
    if src.len() < 16 {
        let (dst_chunks, _) = dst.as_chunks_mut::<2>();
        for (&s, d) in src.iter().zip(dst_chunks) {
            let value = (s.clamp(0.0, 1.0) * 65535.0).round() as u16;
            d.copy_from_slice(&value.to_be_bytes());
        }
        return;
    }
    dispatch!(Level::new(), simd => f32_to_u16_be_simd(simd, src, dst));
}

#[inline]
fn force_opaque_rgba8_bytes_simd<S: Simd>(simd: S, rgba: &mut [u8]) {
    const STRIDE: usize = 16 * RGBA_CHANNELS;
    let opaque = u8x16::splat(simd, 255);
    let (chunks, rem) = rgba.as_chunks_mut::<STRIDE>();

    for chunk in chunks {
        let [r, g, b, _] = u8x16::load_four_interleaved(simd, chunk);
        u8x16::store_four_interleaved([r, g, b, opaque], chunk);
    }

    let (tail_pxs, _) = rem.as_chunks_mut::<RGBA_CHANNELS>();
    for px in tail_pxs {
        px[3] = 255;
    }
}

pub fn force_opaque_rgba8_bytes(rgba: &mut [u8]) {
    assert_eq!(rgba.len() % RGBA_CHANNELS, 0);
    if rgba.len() < 64 {
        let (pxs, _) = rgba.as_chunks_mut::<RGBA_CHANNELS>();
        for px in pxs {
            px[3] = 255;
        }
        return;
    }
    dispatch!(Level::new(), simd => force_opaque_rgba8_bytes_simd(simd, rgba));
}

#[inline]
fn force_opaque_f32_simd<S: Simd>(simd: S, rgba: &mut [f32]) {
    const STRIDE: usize = 4 * RGBA_CHANNELS;
    let opaque = f32x4::splat(simd, 1.0);
    let (chunks, rem) = rgba.as_chunks_mut::<STRIDE>();

    for chunk in chunks {
        let [r, g, b, _] = f32x4::load_four_interleaved(simd, chunk);
        f32x4::store_four_interleaved([r, g, b, opaque], chunk);
    }

    let (tail_pxs, _) = rem.as_chunks_mut::<RGBA_CHANNELS>();
    for px in tail_pxs {
        px[3] = 1.0;
    }
}

pub fn force_opaque_f32(rgba: &mut [f32]) {
    assert_eq!(rgba.len() % RGBA_CHANNELS, 0);
    if rgba.len() < 16 {
        let (pxs, _) = rgba.as_chunks_mut::<RGBA_CHANNELS>();
        for px in pxs {
            px[3] = 1.0;
        }
        return;
    }
    dispatch!(Level::new(), simd => force_opaque_f32_simd(simd, rgba));
}

#[inline]
fn expand_luma_to_rgba8_simd<S: Simd>(simd: S, src: &[u8], dst: &mut [u8]) {
    let opaque = u8x16::splat(simd, 255);
    let (src_chunks, src_rem) = src.as_chunks::<16>();
    let (dst_chunks, dst_rem) = dst.as_chunks_mut::<64>();

    for (src_chunk, dst_chunk) in src_chunks.iter().zip(dst_chunks) {
        let l = u8x16::from_slice(simd, src_chunk);
        u8x16::store_four_interleaved([l, l, l, opaque], dst_chunk);
    }

    let (tail_dst, _) = dst_rem.as_chunks_mut::<RGBA_CHANNELS>();
    for (&l, dst_px) in src_rem.iter().zip(tail_dst) {
        dst_px[0] = l;
        dst_px[1] = l;
        dst_px[2] = l;
        dst_px[3] = 255;
    }
}

pub fn expand_luma_to_rgba8(src: &[u8]) -> Vec<u8> {
    let mut dst = vec![0_u8; src.len() * RGBA_CHANNELS];
    if src.len() < 16 {
        let (dst_pxs, _) = dst.as_chunks_mut::<RGBA_CHANNELS>();
        for (&l, dst_px) in src.iter().zip(dst_pxs) {
            dst_px[0] = l;
            dst_px[1] = l;
            dst_px[2] = l;
            dst_px[3] = 255;
        }
        return dst;
    }
    dispatch!(Level::new(), simd => expand_luma_to_rgba8_simd(simd, src, &mut dst));
    dst
}

#[inline]
fn expand_lumaa_to_rgba8_simd<S: Simd>(simd: S, src: &[u8], dst: &mut [u8]) {
    let (src_chunks, src_rem) = src.as_chunks::<32>();
    let (dst_chunks, dst_rem) = dst.as_chunks_mut::<64>();

    for (src_chunk, dst_chunk) in src_chunks.iter().zip(dst_chunks) {
        let v0 = u8x16::from_slice(simd, &src_chunk[..16]);
        let v1 = u8x16::from_slice(simd, &src_chunk[16..]);
        let (l, a) = v0.deinterleave(v1);
        u8x16::store_four_interleaved([l, l, l, a], dst_chunk);
    }

    let (tail_src, _) = src_rem.as_chunks::<2>();
    let (tail_dst, _) = dst_rem.as_chunks_mut::<RGBA_CHANNELS>();
    for (src_px, dst_px) in tail_src.iter().zip(tail_dst) {
        dst_px[0] = src_px[0];
        dst_px[1] = src_px[0];
        dst_px[2] = src_px[0];
        dst_px[3] = src_px[1];
    }
}

pub fn expand_lumaa_to_rgba8(src: &[u8]) -> Vec<u8> {
    let pixels = src.len() / 2;
    let mut dst = vec![0_u8; pixels * RGBA_CHANNELS];
    if pixels < 16 {
        let (src_pxs, _) = src.as_chunks::<2>();
        let (dst_pxs, _) = dst.as_chunks_mut::<RGBA_CHANNELS>();
        for (src_px, dst_px) in src_pxs.iter().zip(dst_pxs) {
            dst_px[0] = src_px[0];
            dst_px[1] = src_px[0];
            dst_px[2] = src_px[0];
            dst_px[3] = src_px[1];
        }
        return dst;
    }
    dispatch!(Level::new(), simd => expand_lumaa_to_rgba8_simd(simd, src, &mut dst));
    dst
}

#[inline]
fn expand_luma_to_rgba_f32_simd<S: Simd>(simd: S, src: &[f32], dst: &mut [f32]) {
    let opaque = f32x4::splat(simd, 1.0);
    let (src_chunks, src_rem) = src.as_chunks::<4>();
    let (dst_chunks, dst_rem) = dst.as_chunks_mut::<16>();

    for (src_chunk, dst_chunk) in src_chunks.iter().zip(dst_chunks) {
        let l = f32x4::from_slice(simd, src_chunk);
        f32x4::store_four_interleaved([l, l, l, opaque], dst_chunk);
    }

    let (tail_dst, _) = dst_rem.as_chunks_mut::<RGBA_CHANNELS>();
    for (&l, dst_px) in src_rem.iter().zip(tail_dst) {
        dst_px[0] = l;
        dst_px[1] = l;
        dst_px[2] = l;
        dst_px[3] = 1.0;
    }
}

pub fn expand_luma_to_rgba_f32(src: &[f32]) -> Vec<f32> {
    let mut dst = vec![0.0_f32; src.len() * RGBA_CHANNELS];
    if src.len() < 16 {
        let (dst_pxs, _) = dst.as_chunks_mut::<RGBA_CHANNELS>();
        for (&l, dst_px) in src.iter().zip(dst_pxs) {
            dst_px[0] = l;
            dst_px[1] = l;
            dst_px[2] = l;
            dst_px[3] = 1.0;
        }
        return dst;
    }
    dispatch!(Level::new(), simd => expand_luma_to_rgba_f32_simd(simd, src, &mut dst));
    dst
}

#[inline]
fn expand_lumaa_to_rgba_f32_simd<S: Simd>(simd: S, src: &[f32], dst: &mut [f32]) {
    let (src_chunks, src_rem) = src.as_chunks::<8>();
    let (dst_chunks, dst_rem) = dst.as_chunks_mut::<16>();

    for (src_chunk, dst_chunk) in src_chunks.iter().zip(dst_chunks) {
        let v0 = f32x4::from_slice(simd, &src_chunk[..4]);
        let v1 = f32x4::from_slice(simd, &src_chunk[4..]);
        let (l, a) = v0.deinterleave(v1);
        f32x4::store_four_interleaved([l, l, l, a], dst_chunk);
    }

    let (tail_src, _) = src_rem.as_chunks::<2>();
    let (tail_dst, _) = dst_rem.as_chunks_mut::<RGBA_CHANNELS>();
    for (src_px, dst_px) in tail_src.iter().zip(tail_dst) {
        dst_px[0] = src_px[0];
        dst_px[1] = src_px[0];
        dst_px[2] = src_px[0];
        dst_px[3] = src_px[1];
    }
}

pub fn expand_lumaa_to_rgba_f32(src: &[f32]) -> Vec<f32> {
    let pixels = src.len() / 2;
    let mut dst = vec![0.0_f32; pixels * RGBA_CHANNELS];
    if pixels < 16 {
        let (src_pxs, _) = src.as_chunks::<2>();
        let (dst_pxs, _) = dst.as_chunks_mut::<RGBA_CHANNELS>();
        for (src_px, dst_px) in src_pxs.iter().zip(dst_pxs) {
            dst_px[0] = src_px[0];
            dst_px[1] = src_px[0];
            dst_px[2] = src_px[0];
            dst_px[3] = src_px[1];
        }
        return dst;
    }
    dispatch!(Level::new(), simd => expand_lumaa_to_rgba_f32_simd(simd, src, &mut dst));
    dst
}

pub fn expand_rgb_to_rgba8(src: &[u8]) -> Vec<u8> {
    let pixels = src.len() / 3;
    let mut dst = vec![0_u8; pixels * RGBA_CHANNELS];
    let (src_pxs, _) = src.as_chunks::<3>();
    let (dst_pxs, _) = dst.as_chunks_mut::<RGBA_CHANNELS>();
    for (src_px, dst_px) in src_pxs.iter().zip(dst_pxs) {
        dst_px[0] = src_px[0];
        dst_px[1] = src_px[1];
        dst_px[2] = src_px[2];
        dst_px[3] = 255;
    }
    dst
}

pub fn expand_rgb_to_rgba_f32(src: &[f32]) -> Vec<f32> {
    let pixels = src.len() / 3;
    let mut dst = vec![0.0_f32; pixels * RGBA_CHANNELS];
    let (src_pxs, _) = src.as_chunks::<3>();
    let (dst_pxs, _) = dst.as_chunks_mut::<RGBA_CHANNELS>();
    for (src_px, dst_px) in src_pxs.iter().zip(dst_pxs) {
        dst_px[0] = src_px[0];
        dst_px[1] = src_px[1];
        dst_px[2] = src_px[2];
        dst_px[3] = 1.0;
    }
    dst
}

#[inline]
fn srgb_decode_f32x4<S: Simd>(simd: S, value: f32x4<S>) -> f32x4<S> {
    let mag = value.abs();
    let linear_small = mag / f32x4::splat(simd, 12.92);
    let base = (mag + f32x4::splat(simd, 0.055)) / f32x4::splat(simd, 1.055);
    let mut out = [0.0_f32; 4];
    for (dst, &v) in out.iter_mut().zip(base.as_slice()) {
        *dst = v.powf(2.4);
    }
    let linear_pow = f32x4::from_slice(simd, &out);
    let small = mag.simd_le(f32x4::splat(simd, 0.040_45));
    small.select(linear_small, linear_pow).copysign(value)
}

#[inline]
fn srgb_encode_f32x4<S: Simd>(simd: S, value: f32x4<S>) -> f32x4<S> {
    let mag = value.abs();
    let encoded_small = mag * f32x4::splat(simd, 12.92);
    let mut out = [0.0_f32; 4];
    for (dst, &v) in out.iter_mut().zip(mag.as_slice()) {
        *dst = 1.055 * v.powf(1.0 / 2.4) - 0.055;
    }
    let encoded_pow = f32x4::from_slice(simd, &out);
    let small = mag.simd_le(f32x4::splat(simd, 0.003_130_8));
    small.select(encoded_small, encoded_pow).copysign(value)
}

#[inline]
fn matrix3x3_f32_slice_simd<S: Simd>(
    simd: S,
    red: &mut [f32],
    green: &mut [f32],
    blue: &mut [f32],
    matrix: &[[f32; 3]; 3],
) {
    let m00 = S::f32s::splat(simd, matrix[0][0]);
    let m01 = S::f32s::splat(simd, matrix[0][1]);
    let m02 = S::f32s::splat(simd, matrix[0][2]);
    let m10 = S::f32s::splat(simd, matrix[1][0]);
    let m11 = S::f32s::splat(simd, matrix[1][1]);
    let m12 = S::f32s::splat(simd, matrix[1][2]);
    let m20 = S::f32s::splat(simd, matrix[2][0]);
    let m21 = S::f32s::splat(simd, matrix[2][1]);
    let m22 = S::f32s::splat(simd, matrix[2][2]);

    let mut r_chunks = red.chunks_exact_mut(S::f32s::LEN);
    let mut g_chunks = green.chunks_exact_mut(S::f32s::LEN);
    let mut b_chunks = blue.chunks_exact_mut(S::f32s::LEN);
    for ((rc, gc), bc) in r_chunks
        .by_ref()
        .zip(g_chunks.by_ref())
        .zip(b_chunks.by_ref())
    {
        let vr = S::f32s::from_slice(simd, rc);
        let vg = S::f32s::from_slice(simd, gc);
        let vb = S::f32s::from_slice(simd, bc);
        (vr * m00 + vg * m01 + vb * m02).store_slice(rc);
        (vr * m10 + vg * m11 + vb * m12).store_slice(gc);
        (vr * m20 + vg * m21 + vb * m22).store_slice(bc);
    }
    for ((rv, gv), bv) in r_chunks
        .into_remainder()
        .iter_mut()
        .zip(g_chunks.into_remainder())
        .zip(b_chunks.into_remainder())
    {
        let [c0, c1, c2] = [*rv, *gv, *bv];
        *rv = matrix[0][0] * c0 + matrix[0][1] * c1 + matrix[0][2] * c2;
        *gv = matrix[1][0] * c0 + matrix[1][1] * c1 + matrix[1][2] * c2;
        *bv = matrix[2][0] * c0 + matrix[2][1] * c1 + matrix[2][2] * c2;
    }
}

pub fn matrix3x3_f32_slice(
    red: &mut [f32],
    green: &mut [f32],
    blue: &mut [f32],
    matrix: &[[f32; 3]; 3],
) {
    let len = red.len();
    assert_eq!(green.len(), len);
    assert_eq!(blue.len(), len);
    dispatch!(Level::new(), simd => matrix3x3_f32_slice_simd(simd, red, green, blue, matrix));
}

#[inline]
fn convert_premul_f32_srgb_simd<S: Simd>(
    simd: S,
    pixels: &mut [f32],
    from_srgb: bool,
    to_srgb: bool,
    matrix: &[[f32; 3]; 3],
) -> usize {
    const STRIDE: usize = 4 * RGBA_CHANNELS;
    let zero = f32x4::splat(simd, 0.0);
    let one = f32x4::splat(simd, 1.0);
    let m00 = f32x4::splat(simd, matrix[0][0]);
    let m01 = f32x4::splat(simd, matrix[0][1]);
    let m02 = f32x4::splat(simd, matrix[0][2]);
    let m10 = f32x4::splat(simd, matrix[1][0]);
    let m11 = f32x4::splat(simd, matrix[1][1]);
    let m12 = f32x4::splat(simd, matrix[1][2]);
    let m20 = f32x4::splat(simd, matrix[2][0]);
    let m21 = f32x4::splat(simd, matrix[2][1]);
    let m22 = f32x4::splat(simd, matrix[2][2]);
    let (chunks, _) = pixels.as_chunks_mut::<STRIDE>();
    let mut converted_pixels = 0_usize;

    for chunk in chunks {
        let [red, green, blue, alpha] = f32x4::load_four_interleaved(simd, chunk);
        let is_zero = alpha.simd_eq(zero);
        let denom = is_zero.select(one, alpha);
        let ur = is_zero.select(zero, red / denom);
        let ug = is_zero.select(zero, green / denom);
        let ub = is_zero.select(zero, blue / denom);

        let lr = if from_srgb {
            srgb_decode_f32x4(simd, ur)
        } else {
            ur
        };
        let lg = if from_srgb {
            srgb_decode_f32x4(simd, ug)
        } else {
            ug
        };
        let lb = if from_srgb {
            srgb_decode_f32x4(simd, ub)
        } else {
            ub
        };

        let mr = lr * m00 + lg * m01 + lb * m02;
        let mg = lr * m10 + lg * m11 + lb * m12;
        let mb = lr * m20 + lg * m21 + lb * m22;

        let er = if to_srgb {
            srgb_encode_f32x4(simd, mr)
        } else {
            mr
        };
        let eg = if to_srgb {
            srgb_encode_f32x4(simd, mg)
        } else {
            mg
        };
        let eb = if to_srgb {
            srgb_encode_f32x4(simd, mb)
        } else {
            mb
        };

        f32x4::store_four_interleaved([er * alpha, eg * alpha, eb * alpha, alpha], chunk);
        converted_pixels += 4;
    }

    converted_pixels
}

pub fn convert_premul_f32_analytic(
    pixels: &mut [f32],
    from_srgb: bool,
    to_srgb: bool,
    matrix: &[[f32; 3]; 3],
) -> usize {
    if pixels.len() < 16 {
        return 0;
    }
    dispatch!(Level::new(), simd => convert_premul_f32_srgb_simd(simd, pixels, from_srgb, to_srgb, matrix))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scalar_premultiply(c: u8, a: u8) -> u8 {
        u8::try_from((u32::from(c) * u32::from(a) + 127) / 255).unwrap_or(u8::MAX)
    }

    fn scalar_unpremultiply(c: u8, a: u8) -> u8 {
        let alpha = u32::from(a);
        (u32::from(c) * 255 + alpha / 2)
            .checked_div(alpha)
            .map_or(0, |value| u8::try_from(value).unwrap_or(u8::MAX))
    }

    #[test]
    fn exhaustive_premultiply_and_unpremultiply_match_scalar() {
        let mut src = Vec::with_capacity(65_536 * 4);
        for a in 0..=255_u8 {
            for c in 0..=255_u8 {
                src.extend_from_slice(&[c, c ^ 0x55, 255 - c, a]);
            }
        }
        let mut premul = vec![0_u8; src.len()];
        premultiply_rgba8_bytes(&src, &mut premul);
        let (src_pxs, _) = src.as_chunks::<4>();
        let (premul_pxs, _) = premul.as_chunks::<4>();
        for (i, (s, p)) in src_pxs.iter().zip(premul_pxs).enumerate() {
            assert_eq!(
                *p,
                [
                    scalar_premultiply(s[0], s[3]),
                    scalar_premultiply(s[1], s[3]),
                    scalar_premultiply(s[2], s[3]),
                    s[3]
                ],
                "premultiply mismatch at pair {i}"
            );
        }

        let mut unpremul = vec![0_u8; src.len()];
        unpremultiply_rgba8_bytes(&src, &mut unpremul);
        let (unpremul_pxs, _) = unpremul.as_chunks::<4>();
        for (i, (s, u)) in src_pxs.iter().zip(unpremul_pxs).enumerate() {
            assert_eq!(
                *u,
                [
                    scalar_unpremultiply(s[0], s[3]),
                    scalar_unpremultiply(s[1], s[3]),
                    scalar_unpremultiply(s[2], s[3]),
                    s[3]
                ],
                "unpremultiply mismatch at pair {i}"
            );
        }
    }

    #[test]
    fn f32_u8_roundtrip_and_nan_match_scalar() {
        let mut floats: Vec<f32> = (-200_i16..=1800).map(|i| f32::from(i) / 1600.0).collect();
        floats.extend_from_slice(&[
            f32::NAN,
            f32::INFINITY,
            f32::NEG_INFINITY,
            -0.0,
            0.5 / 255.0,
        ]);
        let mut out = vec![0_u8; floats.len()];
        f32_to_u8_clamped(&floats, &mut out);
        for (i, (&src, &got)) in floats.iter().zip(&out).enumerate() {
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            let expected = (src.clamp(0.0, 1.0) * 255.0).round() as u8;
            assert_eq!(got, expected, "f32_to_u8 mismatch at index {i} for {src}");
        }
    }

    #[test]
    fn string_and_byte_scanners_match_scalar() {
        let sample = b"hello world <span> &amp; \"quoted\"\xc2\xa0tail";
        assert_eq!(find_next_in_4(sample, *b"&<>\xC2"), Some(12));
        assert_eq!(find_next_in_5(sample, *b"&<>\"\xC2"), Some(12));
        assert_eq!(find_next_in_5(b"abcdefg", *b"\t\n\x0C\r "), None);
        assert_eq!(count_byte(b"a\nb\nc\nd\n\n0123456789abcdef\n", b'\n'), 6);
        assert!(!has_ascii_uppercase(b"0123456789abcdef-ghij"));
        assert!(has_ascii_uppercase(b"0123456789abcdef-Z"));
        assert!(matches!(
            ascii_lowercase_cow("data-my-component-attr"),
            Cow::Borrowed(_)
        ));
        assert_eq!(
            ascii_lowercase_cow("data-My-Long-Component-Attr"),
            "data-my-long-component-attr"
        );
    }

    #[test]
    fn batch_matchers_match_scalar() {
        let base4 = b"hello <span> & world \"quoted\" \xC2\xA0 end";
        let base5 = b"flex\titems-center\njustify-between\x0Crounded-md\r px-4 ";
        for len in 0..=130 {
            let input4: Vec<u8> = base4.iter().copied().cycle().take(len).collect();
            let mut got4 = Vec::new();
            for_each_in_4(&input4, *b"&<>\xC2", |pos| got4.push(pos));
            let expected4: Vec<usize> = input4
                .iter()
                .enumerate()
                .filter_map(|(i, b)| b"&<>\xC2".contains(b).then_some(i))
                .collect();
            assert_eq!(got4, expected4, "for_each_in_4 mismatch at len {len}");

            let input5: Vec<u8> = base5.iter().copied().cycle().take(len).collect();
            let mut got5 = Vec::new();
            for_each_in_5(&input5, *b"\t\n\x0C\r ", |pos| got5.push(pos));
            let expected5: Vec<usize> = input5
                .iter()
                .enumerate()
                .filter_map(|(i, b)| b"\t\n\x0C\r ".contains(b).then_some(i))
                .collect();
            assert_eq!(got5, expected5, "for_each_in_5 mismatch at len {len}");
        }
        let no_match = vec![b'a'; 130];
        let mut none = Vec::new();
        for_each_in_4(&no_match, *b"&<>\xC2", |pos| none.push(pos));
        for_each_in_5(&no_match, *b"\t\n\x0C\r ", |pos| none.push(pos));
        assert_eq!(none, [] as [usize; 0]);

        let dense = vec![b' '; 130];
        let mut all = Vec::new();
        for_each_in_5(&dense, *b"\t\n\x0C\r ", |pos| all.push(pos));
        assert_eq!(all, (0..130).collect::<Vec<_>>());
    }

    #[test]
    fn split_ascii_whitespace_matches_std() {
        let base = "  alpha\t\tbeta\n\x0C\r gamma-Δ 한글  x y   end_token  ";
        for char_count in 0..=base.chars().count() * 3 {
            let text: String = base.chars().cycle().take(char_count).collect();
            let mut got = Vec::new();
            split_ascii_whitespace(&text, |tok| got.push(tok));
            let expected: Vec<&str> = text.split_ascii_whitespace().collect();
            assert_eq!(got, expected, "split mismatch for char_count {char_count}");
        }
        let all_ws = "\t\n\x0C\r ".repeat(20);
        let mut empty = Vec::new();
        split_ascii_whitespace(&all_ws, |tok| empty.push(tok));
        assert_eq!(empty, [] as [&str; 0]);

        let one_word = "a".repeat(70);
        let mut single = Vec::new();
        split_ascii_whitespace(&one_word, |tok| single.push(tok));
        assert_eq!(single, vec![one_word.as_str()]);
    }

    #[test]
    fn count_byte_across_block_flush_matches_scalar() {
        let all_newlines = vec![b'\n'; 5200];
        assert_eq!(count_byte(&all_newlines, b'\n'), 5200);
        let no_newlines = vec![b'x'; 5200];
        assert_eq!(count_byte(&no_newlines, b'\n'), 0);
        let mixed: Vec<u8> = b"line1\nline2\nline3\n"
            .iter()
            .copied()
            .cycle()
            .take(5200)
            .collect();
        let expected = mixed
            .iter()
            .fold(0_usize, |acc, &b| acc + usize::from(b == b'\n'));
        assert_eq!(count_byte(&mixed, b'\n'), expected);
    }
}
