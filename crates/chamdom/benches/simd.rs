use std::fmt::Write as _;
use std::hint::black_box;

use chamdom::Tree;
use chamdom::simd;
use divan::Bencher;

const PIXEL_BYTES: usize = 256 * 256 * 4;
const CLASS_64: &str = "flex items-center justify-between rounded-md px-4 py-2 text-sm";
const CLASS_256: &str = "flex items-center justify-between rounded-md px-4 py-2 text-sm font-medium bg-slate-900 text-white shadow-sm hover:bg-slate-800 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-slate-500 transition-colors duration-150 ease-in-out gap-2";

fn main() {
    divan::main();
}

fn make_rgba8() -> Vec<u8> {
    (0..PIXEL_BYTES)
        .map(|i| u8::try_from((i * 37 + (i >> 3)) & 0xFF).unwrap_or(0))
        .collect()
}

fn make_f32() -> Vec<f32> {
    (0..PIXEL_BYTES)
        .map(|i| f32::from(u8::try_from(i & 0xFF).unwrap_or(0)) / 255.0)
        .collect()
}

fn make_article_html() -> String {
    let mut html = String::with_capacity(55_000);
    html.push_str("<!DOCTYPE html><html><head><title>Article</title></head><body><main>");
    for i in 0..220 {
        let _ = write!(
            html,
            "<article class=\"post card shadow-sm\" data-index=\"{i}\"><h2>Section &amp; Title {i}</h2><p>Paragraph text with <code>inline code</code>, attributes, and plain prose content across several sentences.</p></article>"
        );
    }
    html.push_str("</main></body></html>");
    html
}

fn make_table_html() -> String {
    let mut html = String::with_capacity(180_000);
    html.push_str("<!DOCTYPE html><html><body><table><tbody>");
    for i in 0..2000 {
        let _ = write!(
            html,
            "<tr data-row=\"{i}\" class=\"row even\"><td>{i}</td><td>cell-a</td><td>cell-b</td><td>cell-c</td></tr>"
        );
    }
    html.push_str("</tbody></table></body></html>");
    html
}

#[divan::bench]
fn premultiply_rgba8_scalar(bencher: Bencher) {
    let src = make_rgba8();
    let mut dst = vec![0_u8; src.len()];
    bencher.bench_local(|| {
        let (src_pxs, _) = black_box(&src).as_chunks::<4>();
        let (dst_pxs, _) = dst.as_chunks_mut::<4>();
        for (s, d) in src_pxs.iter().zip(dst_pxs) {
            let alpha = u32::from(s[3]);
            d[0] = u8::try_from((u32::from(s[0]) * alpha + 127) / 255).unwrap_or(u8::MAX);
            d[1] = u8::try_from((u32::from(s[1]) * alpha + 127) / 255).unwrap_or(u8::MAX);
            d[2] = u8::try_from((u32::from(s[2]) * alpha + 127) / 255).unwrap_or(u8::MAX);
            d[3] = s[3];
        }
        black_box(&dst);
    });
}

#[divan::bench]
fn premultiply_rgba8_simd(bencher: Bencher) {
    let src = make_rgba8();
    let mut dst = vec![0_u8; src.len()];
    bencher.bench_local(|| {
        simd::premultiply_rgba8_bytes(black_box(&src), &mut dst);
        black_box(&dst);
    });
}

#[divan::bench]
fn unpremultiply_rgba8_scalar(bencher: Bencher) {
    let src = make_rgba8();
    let mut dst = vec![0_u8; src.len()];
    bencher.bench_local(|| {
        let (src_pxs, _) = black_box(&src).as_chunks::<4>();
        let (dst_pxs, _) = dst.as_chunks_mut::<4>();
        for (s, d) in src_pxs.iter().zip(dst_pxs) {
            let alpha = u32::from(s[3]);
            let scale = |c: u8| {
                (u32::from(c) * 255 + alpha / 2)
                    .checked_div(alpha)
                    .map_or(0, |v| u8::try_from(v).unwrap_or(u8::MAX))
            };
            d[0] = scale(s[0]);
            d[1] = scale(s[1]);
            d[2] = scale(s[2]);
            d[3] = s[3];
        }
        black_box(&dst);
    });
}

#[divan::bench]
fn unpremultiply_rgba8_simd(bencher: Bencher) {
    let src = make_rgba8();
    let mut dst = vec![0_u8; src.len()];
    bencher.bench_local(|| {
        simd::unpremultiply_rgba8_bytes(black_box(&src), &mut dst);
        black_box(&dst);
    });
}

#[divan::bench]
fn u8_to_f32_scalar(bencher: Bencher) {
    let src = make_rgba8();
    let mut dst = vec![0.0_f32; src.len()];
    bencher.bench_local(|| {
        for (&s, d) in black_box(&src).iter().zip(&mut dst) {
            *d = f32::from(s) / 255.0;
        }
        black_box(&dst);
    });
}

#[divan::bench]
fn u8_to_f32_simd(bencher: Bencher) {
    let src = make_rgba8();
    let mut dst = vec![0.0_f32; src.len()];
    bencher.bench_local(|| {
        simd::u8_to_f32_norm(black_box(&src), &mut dst);
        black_box(&dst);
    });
}

#[divan::bench]
fn f32_to_u8_scalar(bencher: Bencher) {
    let src = make_f32();
    let mut dst = vec![0_u8; src.len()];
    bencher.bench_local(|| {
        for (&s, d) in black_box(&src).iter().zip(&mut dst) {
            #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
            {
                *d = (s.clamp(0.0, 1.0) * 255.0).round() as u8;
            }
        }
        black_box(&dst);
    });
}

#[divan::bench]
fn f32_to_u8_simd(bencher: Bencher) {
    let src = make_f32();
    let mut dst = vec![0_u8; src.len()];
    bencher.bench_local(|| {
        simd::f32_to_u8_clamped(black_box(&src), &mut dst);
        black_box(&dst);
    });
}

#[divan::bench]
fn count_byte_scalar(bencher: Bencher) {
    let script: Vec<u8> = b"const value = a + b;\nreturn value * 2;\n"
        .iter()
        .copied()
        .cycle()
        .take(16_384)
        .collect();
    bencher.bench(|| {
        black_box(&script)
            .iter()
            .fold(0_usize, |acc, &b| acc + usize::from(b == b'\n'))
    });
}

#[divan::bench]
fn count_byte_simd(bencher: Bencher) {
    let script: Vec<u8> = b"const value = a + b;\nreturn value * 2;\n"
        .iter()
        .copied()
        .cycle()
        .take(16_384)
        .collect();
    bencher.bench(|| simd::count_byte(black_box(&script), b'\n'));
}

#[divan::bench]
fn ascii_lowercase_lower_only_std(bencher: Bencher) {
    let attr = "data-custom-long-component-attribute-name-for-benchmarking-purposes-only-0123456789abcdef0123456789abcdef-tail-lowercase-value";
    bencher.bench(|| black_box(attr).to_ascii_lowercase());
}

#[divan::bench]
fn ascii_lowercase_lower_only_simd(bencher: Bencher) {
    let attr = "data-custom-long-component-attribute-name-for-benchmarking-purposes-only-0123456789abcdef0123456789abcdef-tail-lowercase-value";
    bencher.bench(|| simd::ascii_lowercase_cow(black_box(attr)));
}

#[divan::bench]
fn ascii_lowercase_mixed_std(bencher: Bencher) {
    let attr = "data-custom-long-component-attribute-name-for-benchmarking-purposes-only-0123456789abcdef0123456789abcdef-Tail-MixedCase-Val";
    bencher.bench(|| black_box(attr).to_ascii_lowercase());
}

#[divan::bench]
fn ascii_lowercase_mixed_simd(bencher: Bencher) {
    let attr = "data-custom-long-component-attribute-name-for-benchmarking-purposes-only-0123456789abcdef0123456789abcdef-Tail-MixedCase-Val";
    bencher.bench(|| simd::ascii_lowercase_cow(black_box(attr)));
}

#[divan::bench(args = [CLASS_64, CLASS_256])]
fn split_whitespace_std(bencher: Bencher, classes: &str) {
    bencher.bench(|| {
        let mut count = 0_usize;
        for token in black_box(classes).split_ascii_whitespace() {
            count += token.len();
        }
        count
    });
}

#[divan::bench(args = [CLASS_64, CLASS_256])]
fn split_whitespace_simd(bencher: Bencher, classes: &str) {
    bencher.bench(|| {
        let mut count = 0_usize;
        simd::split_ascii_whitespace(black_box(classes), |token| {
            count += token.len();
        });
        count
    });
}

#[divan::bench]
fn parse_article_50kb(bencher: Bencher) {
    let html = make_article_html();
    bencher.bench(|| {
        let mut tree = Tree::default();
        black_box(tree.parse_html_document(black_box(&html), false))
    });
}

#[divan::bench]
fn parse_table_2000_rows(bencher: Bencher) {
    let html = make_table_html();
    bencher.bench(|| {
        let mut tree = Tree::default();
        black_box(tree.parse_html_document(black_box(&html), false))
    });
}
