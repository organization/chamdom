use std::io::Cursor;
use std::sync::Arc;

use vello_cpu::color::PremulRgba8;
use vello_cpu::{FloatPixmap, Pixmap};
use zune_core::bytestream::ZCursor;
use zune_core::colorspace::ColorSpace;
use zune_core::options::DecoderOptions;

use super::profile::{CmykProfile, Conversion, Profile};

const MAX_SIDE: usize = 16_384;

fn options() -> DecoderOptions {
    DecoderOptions::new_fast()
        .set_max_width(MAX_SIDE)
        .set_max_height(MAX_SIDE)
}

#[derive(Clone)]
pub struct Bitmap {
    pub pixmap: Arc<Pixmap>,
    pub float: Option<Arc<FloatPixmap>>,
    pub profile: Arc<Profile>,
}

impl Bitmap {
    pub fn new(pixmap: Pixmap, profile: Arc<Profile>) -> Self {
        Self {
            pixmap: Arc::new(pixmap),
            float: None,
            profile,
        }
    }

    pub fn from_float(
        width: u16,
        height: u16,
        pixels: Vec<[f32; 4]>,
        profile: Arc<Profile>,
    ) -> Option<Self> {
        let mut pixmap = Pixmap::new(width, height);
        for (target, &source) in pixmap.data_mut().iter_mut().zip(&pixels) {
            *target = premultiply(unpremultiply_f32(source).map(super::color::channel));
        }
        Some(Self {
            pixmap: Arc::new(pixmap),
            float: Some(Arc::new(FloatPixmap::new(width, height, pixels)?)),
            profile,
        })
    }

    pub fn float_in(&self, profile: &Profile) -> FloatPixmap {
        let pixels: Vec<[f32; 4]> = match &self.float {
            Some(float) => float.data().to_vec(),
            None => self
                .pixmap
                .data()
                .iter()
                .map(|pixel| [pixel.r, pixel.g, pixel.b, pixel.a].map(|c| f32::from(c) / 255.0))
                .collect(),
        };
        let pixels = match Conversion::new(&self.profile, profile) {
            Some(conversion) => pixels
                .into_iter()
                .map(|pixel| {
                    let [red, green, blue, alpha] = unpremultiply_f32(pixel);
                    let [red, green, blue] = conversion.rgb_f32([red, green, blue]);
                    premultiply_f32([red, green, blue, alpha])
                })
                .collect(),
            None => pixels,
        };
        FloatPixmap::new(self.pixmap.width(), self.pixmap.height(), pixels)
            .expect("the pixel count matches the bitmap size")
    }

    pub fn pixmap_in(&self, profile: &Profile) -> Arc<Pixmap> {
        Conversion::new(&self.profile, profile).map_or_else(
            || self.pixmap.clone(),
            |conversion| Arc::new(conversion.pixmap(&self.pixmap)),
        )
    }
}

pub fn premultiply([red, green, blue, alpha]: [u8; 4]) -> PremulRgba8 {
    let scale = |channel: u8| {
        u8::try_from((u32::from(channel) * u32::from(alpha) + 127) / 255).unwrap_or(u8::MAX)
    };
    PremulRgba8 {
        r: scale(red),
        g: scale(green),
        b: scale(blue),
        a: alpha,
    }
}

pub fn premultiply_f32([red, green, blue, alpha]: [f32; 4]) -> [f32; 4] {
    [red * alpha, green * alpha, blue * alpha, alpha]
}

pub fn unpremultiply_f32([red, green, blue, alpha]: [f32; 4]) -> [f32; 4] {
    if alpha == 0.0 {
        [0.0; 4]
    } else {
        [red / alpha, green / alpha, blue / alpha, alpha]
    }
}

pub fn from_rgba_f32(width: usize, height: usize, rgba: &[f32]) -> Option<Vec<[f32; 4]>> {
    if rgba.len() < width.checked_mul(height)?.checked_mul(4)? {
        return None;
    }
    Some(
        rgba.as_chunks::<4>().0[..width * height]
            .iter()
            .map(|&pixel| premultiply_f32(pixel))
            .collect(),
    )
}

pub fn unpremultiply(pixel: PremulRgba8) -> [u8; 4] {
    let alpha = u32::from(pixel.a);
    let scale = |channel: u8| {
        (u32::from(channel) * 255 + alpha / 2)
            .checked_div(alpha)
            .map_or(0, |value| u8::try_from(value).unwrap_or(u8::MAX))
    };
    [scale(pixel.r), scale(pixel.g), scale(pixel.b), pixel.a]
}

pub fn from_rgba(width: usize, height: usize, rgba: &[u8]) -> Option<Pixmap> {
    let (width, height) = (u16::try_from(width).ok()?, u16::try_from(height).ok()?);
    if rgba.len() < usize::from(width) * usize::from(height) * 4 {
        return None;
    }
    let mut pixmap = Pixmap::new(width, height);
    for (pixel, source) in pixmap.data_mut().iter_mut().zip(rgba.as_chunks::<4>().0) {
        *pixel = premultiply(*source);
    }
    Some(pixmap)
}

fn tagged(pixmap: Pixmap, profile: Option<Arc<Profile>>) -> Bitmap {
    Bitmap::new(pixmap, profile.unwrap_or_else(Profile::srgb))
}

fn exif_orientation(exif: &[u8]) -> Option<u16> {
    let big_endian = match exif.get(..2)? {
        b"MM" => true,
        b"II" => false,
        _ => return None,
    };
    let short = |offset: usize| {
        let bytes = *exif.get(offset..)?.first_chunk()?;
        Some(if big_endian {
            u16::from_be_bytes(bytes)
        } else {
            u16::from_le_bytes(bytes)
        })
    };
    let directory = usize::try_from(if big_endian {
        u32::from_be_bytes(*exif.get(4..)?.first_chunk()?)
    } else {
        u32::from_le_bytes(*exif.get(4..)?.first_chunk()?)
    })
    .ok()?;
    (0..usize::from(short(directory)?)).find_map(|index| {
        let entry = directory + 2 + index * 12;
        if short(entry)? == 0x0112 {
            short(entry + 8)
        } else {
            None
        }
    })
}

fn orient(pixmap: Pixmap, exif: Option<&[u8]>) -> Pixmap {
    let orientation = exif.and_then(exif_orientation).unwrap_or(1);
    if !(2..=8).contains(&orientation) {
        return pixmap;
    }
    let (width, height) = (pixmap.width(), pixmap.height());
    let mut oriented = if orientation >= 5 {
        Pixmap::new(height, width)
    } else {
        Pixmap::new(width, height)
    };
    let (w, h) = (usize::from(width), usize::from(height));
    let columns = usize::from(oriented.width());
    let source = pixmap.data();
    for (index, pixel) in oriented.data_mut().iter_mut().enumerate() {
        let (x, y) = (index % columns, index / columns);
        let (source_x, source_y) = match orientation {
            2 => (w - 1 - x, y),
            3 => (w - 1 - x, h - 1 - y),
            4 => (x, h - 1 - y),
            5 => (y, x),
            6 => (y, h - 1 - x),
            7 => (w - 1 - y, h - 1 - x),
            _ => (w - 1 - y, x),
        };
        *pixel = source[source_y * w + source_x];
    }
    oriented
}

fn chunk_length(bytes: &[u8], offset: usize) -> Option<usize> {
    usize::try_from(u32::from_be_bytes(*bytes.get(offset..)?.first_chunk()?)).ok()
}

fn png_cicp(bytes: &[u8]) -> Option<Arc<Profile>> {
    let mut offset = 8;
    loop {
        let length = chunk_length(bytes, offset)?;
        match bytes.get(offset + 4..offset + 8)? {
            b"IDAT" => return None,
            b"cICP" if length == 4 => {
                return Profile::from_cicp(*bytes.get(offset + 8..)?.first_chunk()?);
            }
            _ => offset += 12 + length,
        }
    }
}

fn crc32(bytes: &[u8]) -> u32 {
    !bytes.iter().fold(u32::MAX, |crc, &byte| {
        (0..8).fold(crc ^ u32::from(byte), |crc, _| {
            (crc >> 1) ^ (0xEDB8_8320 & (crc & 1).wrapping_neg())
        })
    })
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
pub fn encode_png16(rgba: &[f32], width: u16, height: u16, profile: &Profile) -> Vec<u8> {
    let samples: Vec<u8> = rgba
        .iter()
        .flat_map(|value| ((value.clamp(0.0, 1.0) * 65535.0).round() as u16).to_be_bytes())
        .collect();
    encode(
        &samples,
        width,
        height,
        profile,
        zune_core::bit_depth::BitDepth::Sixteen,
    )
}

pub fn encode_png(rgba: &[u8], width: u16, height: u16, profile: &Profile) -> Vec<u8> {
    encode(
        rgba,
        width,
        height,
        profile,
        zune_core::bit_depth::BitDepth::Eight,
    )
}

fn encode(
    rgba: &[u8],
    width: u16,
    height: u16,
    profile: &Profile,
    depth: zune_core::bit_depth::BitDepth,
) -> Vec<u8> {
    let options = zune_core::options::EncoderOptions::new(
        usize::from(width),
        usize::from(height),
        ColorSpace::RGBA,
        depth,
    );
    let mut out = Vec::new();
    zune_png::PngEncoder::new(rgba, options)
        .encode(&mut out)
        .expect("encoding into a Vec does not fail");
    if let Some(code) = profile
        .cicp()
        .filter(|_| profile.color_space() != style::color::ColorSpace::Srgb)
    {
        let mut chunk = [0; 16];
        chunk[..4].copy_from_slice(&4_u32.to_be_bytes());
        chunk[4..8].copy_from_slice(b"cICP");
        chunk[8..12].copy_from_slice(&code);
        let crc = crc32(&chunk[4..12]);
        chunk[12..].copy_from_slice(&crc.to_be_bytes());
        out.splice(33..33, chunk);
    }
    out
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

fn png(bytes: &[u8]) -> Option<Bitmap> {
    let mut decoder = zune_png::PngDecoder::new_with_options(
        ZCursor::new(bytes),
        options().png_set_strip_to_8bit(true),
    );
    decoder.decode_headers().ok()?;
    let (width, height) = decoder.dimensions()?;
    let icc = decoder.info()?.icc_profile.clone();
    let samples = decoder.decode().ok()?.u8()?;
    let exif = decoder.info()?.exif.clone();
    let colorspace = decoder.colorspace()?;
    let pixmap = orient(
        from_rgba(width, height, &expand(&samples, colorspace)?)?,
        exif.as_deref(),
    );
    let profile = png_cicp(bytes).or_else(|| icc.as_deref().and_then(Profile::from_icc));
    let oriented = exif
        .as_deref()
        .and_then(exif_orientation)
        .is_none_or(|orientation| orientation == 1);
    if decoder.depth() == Some(zune_core::bit_depth::BitDepth::Sixteen) && oriented {
        let mut wide = zune_png::PngDecoder::new_with_options(ZCursor::new(bytes), options());
        if let Ok(zune_core::result::DecodingResult::U16(samples)) = wide.decode() {
            let samples: Vec<f32> = samples
                .iter()
                .map(|&value| f32::from(value) / 65535.0)
                .collect();
            if let Some(rgba) = expand_f32(&samples, colorspace)
                && let Some(pixels) = from_rgba_f32(width, height, &rgba)
                && let (Ok(w), Ok(h)) = (u16::try_from(width), u16::try_from(height))
            {
                return Bitmap::from_float(w, h, pixels, profile.unwrap_or_else(Profile::srgb))
                    .map(|mut bitmap| {
                        bitmap.pixmap = Arc::new(pixmap);
                        bitmap
                    });
            }
        }
    }
    Some(tagged(pixmap, profile))
}

fn expand_f32(samples: &[f32], colorspace: ColorSpace) -> Option<Vec<f32>> {
    Some(match colorspace {
        ColorSpace::RGBA => samples.to_vec(),
        ColorSpace::RGB => samples
            .as_chunks::<3>()
            .0
            .iter()
            .flat_map(|[r, g, b]| [*r, *g, *b, 1.0])
            .collect(),
        ColorSpace::Luma => samples.iter().flat_map(|&l| [l, l, l, 1.0]).collect(),
        ColorSpace::LumaA => samples
            .as_chunks::<2>()
            .0
            .iter()
            .flat_map(|[l, a]| [*l, *l, *l, *a])
            .collect(),
        _ => return None,
    })
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn ycc_to_rgb(luma: u8, blue: u8, red: u8) -> [u8; 3] {
    let (luma, blue, red) = (
        f32::from(luma),
        f32::from(blue) - 128.0,
        f32::from(red) - 128.0,
    );
    [
        luma + 1.402 * red,
        luma - 0.344_136 * blue - 0.714_136 * red,
        luma + 1.772 * blue,
    ]
    .map(|value| value.round().clamp(0.0, 255.0) as u8)
}

fn cmyk_to_rgba(samples: &[u8], ycck: bool, profile: &CmykProfile) -> Vec<u8> {
    samples
        .as_chunks::<4>()
        .0
        .iter()
        .flat_map(|&[first, second, third, black]| {
            let [cyan, magenta, yellow] = if ycck {
                ycc_to_rgb(first, second, third).map(|value| 255 - value)
            } else {
                [first, second, third]
            };
            let ink = [cyan, magenta, yellow, black].map(|value| 1.0 - f32::from(value) / 255.0);
            let [red, green, blue] = profile.to_display_p3(ink);
            [red, green, blue, 255]
        })
        .collect()
}

fn jpeg(bytes: &[u8]) -> Option<Bitmap> {
    let mut decoder = zune_jpeg::JpegDecoder::new_with_options(
        ZCursor::new(bytes),
        options().jpeg_set_out_colorspace(ColorSpace::RGBA),
    );
    decoder.decode_headers().ok()?;
    let icc = decoder.icc_profile();
    let input = decoder.input_colorspace()?;
    let cmyk = icc
        .as_deref()
        .and_then(CmykProfile::from_icc)
        .filter(|_| matches!(input, ColorSpace::CMYK | ColorSpace::YCCK));
    if cmyk.is_some() {
        decoder.set_options(options().jpeg_set_out_colorspace(input));
    }
    let samples = decoder.decode().ok()?;
    let (width, height) = decoder.dimensions()?;
    let (rgba, profile) = match &cmyk {
        Some(cmyk) => (
            cmyk_to_rgba(&samples, input == ColorSpace::YCCK, cmyk),
            Some(Profile::predefined(2)),
        ),
        None => (
            expand(&samples, decoder.output_colorspace()?)?,
            icc.as_deref().and_then(Profile::from_icc),
        ),
    };
    let pixmap = orient(
        from_rgba(width, height, &rgba)?,
        decoder.exif().map(Vec::as_slice),
    );
    Some(tagged(pixmap, profile))
}

fn gif(bytes: &[u8]) -> Option<Pixmap> {
    let mut options = gif::DecodeOptions::new();
    options.set_color_output(gif::ColorOutput::RGBA);
    let mut decoder = options.read_info(Cursor::new(bytes)).ok()?;
    let width = usize::from(decoder.width());
    let height = usize::from(decoder.height());
    if width > MAX_SIDE || height > MAX_SIDE {
        return None;
    }
    let mut canvas = vec![0; width * height * 4];
    let frame = decoder.read_next_frame().ok()??;
    let (left, top) = (usize::from(frame.left), usize::from(frame.top));
    let frame_width = usize::from(frame.width).max(1);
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

fn webp(bytes: &[u8]) -> Option<Bitmap> {
    let mut decoder = image_webp::WebPDecoder::new(Cursor::new(bytes)).ok()?;
    let icc = decoder.icc_profile().ok().flatten();
    let (width, height) = decoder.dimensions();
    let (width, height) = (usize::try_from(width).ok()?, usize::try_from(height).ok()?);
    if width > MAX_SIDE || height > MAX_SIDE {
        return None;
    }
    let mut buffer = vec![0; decoder.output_buffer_size()?];
    decoder.read_image(&mut buffer).ok()?;
    let colorspace = if decoder.has_alpha() {
        ColorSpace::RGBA
    } else {
        ColorSpace::RGB
    };
    let pixmap = from_rgba(width, height, &expand(&buffer, colorspace)?)?;
    Some(tagged(pixmap, icc.as_deref().and_then(Profile::from_icc)))
}

pub fn decode(bytes: &[u8]) -> Option<Bitmap> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        png(bytes)
    } else if bytes.starts_with(&[0xff, 0xd8, 0xff]) {
        jpeg(bytes)
    } else if bytes.starts_with(b"GIF87a") || bytes.starts_with(b"GIF89a") {
        gif(bytes).map(|pixmap| tagged(pixmap, None))
    } else if bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP" {
        webp(bytes)
    } else if bytes.trim_ascii_start().starts_with(b"<") {
        super::svg::decode(bytes)
    } else {
        None
    }
}
