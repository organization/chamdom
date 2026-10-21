use std::io::Cursor;

use vello_cpu::Pixmap;
use zune_core::bytestream::ZCursor;
use zune_core::colorspace::ColorSpace;
use zune_core::options::DecoderOptions;

const MAX_SIDE: usize = 16_384;

fn options() -> DecoderOptions {
    DecoderOptions::new_fast()
        .set_max_width(MAX_SIDE)
        .set_max_height(MAX_SIDE)
}

pub fn from_rgba(width: usize, height: usize, rgba: &[u8]) -> Option<Pixmap> {
    let (width, height) = (u16::try_from(width).ok()?, u16::try_from(height).ok()?);
    if rgba.len() < usize::from(width) * usize::from(height) * 4 {
        return None;
    }
    let mut pixmap = Pixmap::new(width, height);
    for (pixel, source) in pixmap.data_mut().iter_mut().zip(rgba.as_chunks::<4>().0) {
        let alpha = u32::from(source[3]);
        let premultiply =
            |channel: u8| u8::try_from((u32::from(channel) * alpha + 127) / 255).unwrap_or(u8::MAX);
        pixel.r = premultiply(source[0]);
        pixel.g = premultiply(source[1]);
        pixel.b = premultiply(source[2]);
        pixel.a = source[3];
    }
    Some(pixmap)
}

fn expand(samples: &[u8], colorspace: ColorSpace) -> Option<Vec<u8>> {
    Some(match colorspace {
        ColorSpace::RGBA => samples.to_vec(),
        ColorSpace::RGB => samples
            .as_chunks::<3>()
            .0
            .iter()
            .flat_map(|[r, g, b]| [*r, *g, *b, 255])
            .collect(),
        ColorSpace::Luma => samples.iter().flat_map(|&l| [l, l, l, 255]).collect(),
        ColorSpace::LumaA => samples
            .as_chunks::<2>()
            .0
            .iter()
            .flat_map(|[l, a]| [*l, *l, *l, *a])
            .collect(),
        _ => return None,
    })
}

fn png(bytes: &[u8]) -> Option<Pixmap> {
    let mut decoder = zune_png::PngDecoder::new_with_options(
        ZCursor::new(bytes),
        options().png_set_strip_to_8bit(true),
    );
    decoder.decode_headers().ok()?;
    let (width, height) = decoder.dimensions()?;
    let samples = decoder.decode().ok()?.u8()?;
    let colorspace = decoder.colorspace()?;
    from_rgba(width, height, &expand(&samples, colorspace)?)
}

fn jpeg(bytes: &[u8]) -> Option<Pixmap> {
    let mut decoder = zune_jpeg::JpegDecoder::new_with_options(
        ZCursor::new(bytes),
        options().jpeg_set_out_colorspace(ColorSpace::RGBA),
    );
    let samples = decoder.decode().ok()?;
    let (width, height) = decoder.dimensions()?;
    let colorspace = decoder.output_colorspace()?;
    from_rgba(width, height, &expand(&samples, colorspace)?)
}

fn gif(bytes: &[u8]) -> Option<Pixmap> {
    let mut options = gif::DecodeOptions::new();
    options.set_color_output(gif::ColorOutput::RGBA);
    let mut decoder = options.read_info(Cursor::new(bytes)).ok()?;
    let width = usize::from(decoder.width());
    let height = usize::from(decoder.height());
    let mut canvas = vec![0; width * height * 4];
    let frame = decoder.read_next_frame().ok()??;
    let (left, top) = (usize::from(frame.left), usize::from(frame.top));
    let frame_width = usize::from(frame.width);
    for (row, line) in frame.buffer.chunks(frame_width * 4).enumerate() {
        let y = top + row;
        if y >= height {
            break;
        }
        for (column, pixel) in line.chunks(4).enumerate() {
            let x = left + column;
            if x < width {
                let offset = (y * width + x) * 4;
                canvas[offset..offset + 4].copy_from_slice(pixel);
            }
        }
    }
    from_rgba(width, height, &canvas)
}

fn webp(bytes: &[u8]) -> Option<Pixmap> {
    let mut decoder = image_webp::WebPDecoder::new(Cursor::new(bytes)).ok()?;
    let (width, height) = decoder.dimensions();
    let (width, height) = (usize::try_from(width).ok()?, usize::try_from(height).ok()?);
    let mut buffer = vec![0; decoder.output_buffer_size()?];
    decoder.read_image(&mut buffer).ok()?;
    let colorspace = if decoder.has_alpha() {
        ColorSpace::RGBA
    } else {
        ColorSpace::RGB
    };
    from_rgba(width, height, &expand(&buffer, colorspace)?)
}

pub fn decode(bytes: &[u8]) -> Option<Pixmap> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        png(bytes)
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        jpeg(bytes)
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        gif(bytes)
    } else if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        webp(bytes)
    } else {
        None
    }
}
