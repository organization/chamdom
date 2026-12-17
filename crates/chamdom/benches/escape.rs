use std::hint::black_box;
use std::sync::LazyLock;

use divan::Bencher;
use memchr_n::MemchrN;

const LENGTHS: &[usize] = &[4, 8, 16, 32, 64, 128, 256, 1024, 16384];
const TEXT_SET: &[u8] = b"&<>\xC2";
const ATTRIBUTE_SET: &[u8] = b"&<>\"\xC2";
const WHITESPACE_SET: &[u8] = b"\t\n\x0C\r ";
const PROSE: &[u8] = b"The quick brown fox jumps over the lazy dog while reading <code> & notes. ";
const CLASSES: &[u8] = b"flex items-center justify-between rounded-md px-4 py-2 text-sm ";

static TEXT: LazyLock<MemchrN> = LazyLock::new(|| MemchrN::new(TEXT_SET));
static ATTRIBUTE: LazyLock<MemchrN> = LazyLock::new(|| MemchrN::new(ATTRIBUTE_SET));
static WHITESPACE: LazyLock<MemchrN> = LazyLock::new(|| MemchrN::new(WHITESPACE_SET));

fn main() {
    divan::main();
}

fn haystack(source: &[u8], len: usize) -> Vec<u8> {
    source.iter().copied().cycle().take(len).collect()
}

fn scalar_positions(haystack: &[u8], set: &[u8]) -> usize {
    let mut sum = 0;
    let mut start = 0;
    while let Some(offset) = haystack[start..].iter().position(|byte| set.contains(byte)) {
        sum += start + offset;
        start += offset + 1;
    }
    sum
}

fn simd_positions(haystack: &[u8], finder: &MemchrN) -> usize {
    finder.iter(haystack).sum()
}

fn fearless_positions_4(haystack: &[u8], set: [u8; 4]) -> usize {
    let mut sum = 0;
    chamdom::simd::for_each_in_4(haystack, set, |offset| {
        sum += offset;
    });
    sum
}

fn fearless_positions_5(haystack: &[u8], set: [u8; 5]) -> usize {
    let mut sum = 0;
    chamdom::simd::for_each_in_5(haystack, set, |offset| {
        sum += offset;
    });
    sum
}

#[divan::bench(args = LENGTHS)]
fn text_scalar(bencher: Bencher, len: usize) {
    let haystack = haystack(PROSE, len);
    bencher.bench(|| scalar_positions(black_box(&haystack), TEXT_SET));
}

#[divan::bench(args = LENGTHS)]
fn text_memchr_n(bencher: Bencher, len: usize) {
    let haystack = haystack(PROSE, len);
    bencher.bench(|| simd_positions(black_box(&haystack), &TEXT));
}

#[divan::bench(args = LENGTHS)]
fn text_fearless_simd(bencher: Bencher, len: usize) {
    let haystack = haystack(PROSE, len);
    bencher.bench(|| fearless_positions_4(black_box(&haystack), [b'&', b'<', b'>', 0xC2]));
}

#[divan::bench(args = LENGTHS)]
fn attribute_scalar(bencher: Bencher, len: usize) {
    let haystack = haystack(CLASSES, len);
    bencher.bench(|| scalar_positions(black_box(&haystack), ATTRIBUTE_SET));
}

#[divan::bench(args = LENGTHS)]
fn attribute_memchr_n(bencher: Bencher, len: usize) {
    let haystack = haystack(CLASSES, len);
    bencher.bench(|| simd_positions(black_box(&haystack), &ATTRIBUTE));
}

#[divan::bench(args = LENGTHS)]
fn attribute_fearless_simd(bencher: Bencher, len: usize) {
    let haystack = haystack(CLASSES, len);
    bencher.bench(|| fearless_positions_5(black_box(&haystack), [b'&', b'<', b'>', b'"', 0xC2]));
}

#[divan::bench(args = LENGTHS)]
fn whitespace_scalar(bencher: Bencher, len: usize) {
    let haystack = haystack(CLASSES, len);
    bencher.bench(|| scalar_positions(black_box(&haystack), WHITESPACE_SET));
}

#[divan::bench(args = LENGTHS)]
fn whitespace_memchr_n(bencher: Bencher, len: usize) {
    let haystack = haystack(CLASSES, len);
    bencher.bench(|| simd_positions(black_box(&haystack), &WHITESPACE));
}

#[divan::bench(args = LENGTHS)]
fn whitespace_fearless_simd(bencher: Bencher, len: usize) {
    let haystack = haystack(CLASSES, len);
    bencher.bench(|| fearless_positions_5(black_box(&haystack), *b"\t\n\x0C\r "));
}
