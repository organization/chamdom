use std::array::from_fn;
use std::sync::{Arc, LazyLock};

use style::color::{AbsoluteColor, ColorSpace};
use vello_cpu::Pixmap;

use super::color::channel;
use crate::simd;

type Matrix = [[f32; 3]; 3];
type Curve = [f32; 256];

pub const PREDEFINED: [ColorSpace; 4] = [
    ColorSpace::Srgb,
    ColorSpace::SrgbLinear,
    ColorSpace::DisplayP3,
    ColorSpace::DisplayP3Linear,
];

const CICP: [[u8; 2]; 4] = [[1, 13], [1, 8], [12, 13], [12, 8]];

static PROFILES: LazyLock<[Arc<Profile>; 4]> =
    LazyLock::new(|| PREDEFINED.map(|space| Arc::new(Profile::from_css(space))));

#[derive(Clone, Copy, Debug, PartialEq)]
enum Transfer {
    Srgb,
    Linear,
    Table,
}

#[derive(Debug, PartialEq)]
pub struct Profile {
    curves: [Curve; 3],
    to_xyz: Matrix,
    transfer: Transfer,
}

#[allow(clippy::cast_precision_loss)]
fn level(index: usize) -> f32 {
    index as f32 / 255.0
}

fn read_u16(data: &[u8], offset: usize) -> Option<u16> {
    Some(u16::from_be_bytes(*data.get(offset..)?.first_chunk()?))
}

fn read_u32(data: &[u8], offset: usize) -> Option<usize> {
    usize::try_from(u32::from_be_bytes(*data.get(offset..)?.first_chunk()?)).ok()
}

#[allow(clippy::cast_precision_loss)]
fn fixed(data: &[u8], offset: usize) -> Option<f32> {
    Some(i32::from_be_bytes(*data.get(offset..)?.first_chunk()?) as f32 / 65536.0)
}

#[allow(
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation,
    clippy::cast_sign_loss
)]
fn sample(table: &[f32], x: f32) -> f32 {
    let position = x * (table.len() - 1) as f32;
    let index = (position as usize).min(table.len() - 2);
    let fraction = position - index as f32;
    table[index] + (table[index + 1] - table[index]) * fraction
}

#[allow(clippy::many_single_char_names)]
fn curve(tag: &[u8]) -> Option<Curve> {
    match tag.get(..4)? {
        b"curv" => {
            let count = read_u32(tag, 8)?;
            let table = (0..count)
                .map(|index| Some(f32::from(read_u16(tag, 12 + index * 2)?) / 65535.0))
                .collect::<Option<Vec<_>>>()?;
            Some(match count {
                0 => from_fn(level),
                1 => {
                    let gamma = f32::from(read_u16(tag, 12)?) / 256.0;
                    from_fn(|index| level(index).powf(gamma))
                }
                _ => from_fn(|index| sample(&table, level(index))),
            })
        }
        b"para" => {
            let count = *[1, 3, 4, 5, 7].get(usize::from(read_u16(tag, 8)?))?;
            let parameters = (0..count)
                .map(|index| fixed(tag, 12 + index * 4))
                .collect::<Option<Vec<_>>>()?;
            let [g, a, b, c, d, e, f] = match *parameters.as_slice() {
                [g] => [g, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0],
                [g, a, b] => [g, a, b, 0.0, -b / a, 0.0, 0.0],
                [g, a, b, c] => [g, a, b, 0.0, -b / a, c, c],
                [g, a, b, c, d] => [g, a, b, c, d, 0.0, 0.0],
                [g, a, b, c, d, e, f] => [g, a, b, c, d, e, f],
                _ => return None,
            };
            Some(from_fn(|index| {
                let x = level(index);
                if x >= d {
                    (a * x + b).max(0.0).powf(g) + e
                } else {
                    c * x + f
                }
            }))
        }
        _ => None,
    }
}

fn icc_tag<'a>(data: &'a [u8], signature: &[u8]) -> Option<&'a [u8]> {
    let count = read_u32(data, 128)?.min(data.len().saturating_sub(132) / 12);
    (0..count).find_map(|index| {
        let entry = 132 + index * 12;
        if data.get(entry..entry + 4)? != signature {
            return None;
        }
        let offset = read_u32(data, entry + 4)?;
        data.get(offset..offset.checked_add(read_u32(data, entry + 8)?)?)
    })
}

fn multiply(left: &Matrix, right: &Matrix) -> Matrix {
    from_fn(|row| from_fn(|column| (0..3).map(|k| left[row][k] * right[k][column]).sum()))
}

#[allow(clippy::many_single_char_names)]
fn invert(matrix: &Matrix) -> Matrix {
    let [[a, b, c], [d, e, f], [g, h, i]] = *matrix;
    let adjugate = [
        [e * i - f * h, c * h - b * i, b * f - c * e],
        [f * g - d * i, a * i - c * g, c * d - a * f],
        [d * h - e * g, b * g - a * h, a * e - b * d],
    ];
    let determinant = a * adjugate[0][0] + b * adjugate[1][0] + c * adjugate[2][0];
    adjugate.map(|row| row.map(|value| value / determinant))
}

fn encode(curve: &Curve, value: f32) -> u8 {
    let index = match curve.partition_point(|&entry| entry < value) {
        0 => 0,
        256 => 255,
        upper if value - curve[upper - 1] < curve[upper] - value => upper - 1,
        upper => upper,
    };
    u8::try_from(index).unwrap_or(u8::MAX)
}

impl Profile {
    pub fn predefined(index: u32) -> Arc<Self> {
        let profiles = &*PROFILES;
        profiles.get(index as usize).unwrap_or(&profiles[0]).clone()
    }

    pub fn srgb() -> Arc<Self> {
        Self::predefined(0)
    }

    fn index(&self) -> Option<usize> {
        PROFILES
            .iter()
            .position(|known| std::ptr::eq(Arc::as_ptr(known), self))
    }

    pub fn color_space(&self) -> ColorSpace {
        self.index()
            .map_or(ColorSpace::Srgb, |index| PREDEFINED[index])
    }

    pub fn from_cicp(code: [u8; 4]) -> Option<Arc<Self>> {
        let [primaries, transfer, matrix, full_range] = code;
        let index = CICP
            .iter()
            .position(|&known| known == [primaries, transfer])?;
        (matrix == 0 && full_range == 1).then(|| PROFILES[index].clone())
    }

    pub fn cicp(&self) -> Option<[u8; 4]> {
        let [primaries, transfer] = CICP[self.index()?];
        Some([primaries, transfer, 0, 1])
    }

    fn from_css(space: ColorSpace) -> Self {
        let linear = space.get_linear_color_space().unwrap_or(space);
        let curve = from_fn(|index| {
            let value = level(index);
            AbsoluteColor::new(space, value, value, value, 1.0)
                .to_color_space(linear)
                .raw_components()[0]
        });
        let columns = [[1.0, 0.0, 0.0], [0.0, 1.0, 0.0], [0.0, 0.0, 1.0]].map(|[r, g, b]| {
            *AbsoluteColor::new(linear, r, g, b, 1.0)
                .to_color_space(ColorSpace::XyzD50)
                .raw_components()
        });
        Self {
            curves: [curve; 3],
            to_xyz: from_fn(|row| columns.map(|column| column[row])),
            transfer: if linear == space {
                Transfer::Linear
            } else {
                Transfer::Srgb
            },
        }
    }

    pub fn from_icc(data: &[u8]) -> Option<Arc<Self>> {
        if data.get(16..24)? != b"RGB XYZ " || data.get(36..40)? != b"acsp" {
            return None;
        }
        let tag = |signature: &[u8]| icc_tag(data, signature);
        let colorant = |signature: &[u8]| {
            let tag = tag(signature).filter(|tag| tag.starts_with(b"XYZ "))?;
            Some([fixed(tag, 8)?, fixed(tag, 12)?, fixed(tag, 16)?])
        };
        let [red, green, blue] = [colorant(b"rXYZ")?, colorant(b"gXYZ")?, colorant(b"bXYZ")?];
        let profile = Self {
            curves: [
                curve(tag(b"rTRC")?)?,
                curve(tag(b"gTRC")?)?,
                curve(tag(b"bTRC")?)?,
            ],
            to_xyz: from_fn(|row| [red[row], green[row], blue[row]]),
            transfer: Transfer::Table,
        };
        Some(
            PROFILES
                .iter()
                .find(|known| known.approximates(&profile))
                .cloned()
                .unwrap_or_else(|| Arc::new(profile)),
        )
    }

    fn decode(&self, channel: usize, value: f32) -> f32 {
        match self.transfer {
            Transfer::Linear => value,
            Transfer::Srgb => {
                let magnitude = value.abs();
                let linear = if magnitude <= 0.040_45 {
                    magnitude / 12.92
                } else {
                    ((magnitude + 0.055) / 1.055).powf(2.4)
                };
                linear.copysign(value)
            }
            Transfer::Table => sample(&self.curves[channel], value.clamp(0.0, 1.0)),
        }
    }

    #[allow(clippy::cast_precision_loss)]
    fn encode(&self, channel: usize, value: f32) -> f32 {
        match self.transfer {
            Transfer::Linear => value,
            Transfer::Srgb => {
                let magnitude = value.abs();
                let encoded = if magnitude <= 0.003_130_8 {
                    magnitude * 12.92
                } else {
                    1.055 * magnitude.powf(1.0 / 2.4) - 0.055
                };
                encoded.copysign(value)
            }
            Transfer::Table => {
                let curve = &self.curves[channel];
                let upper = curve.partition_point(|&entry| entry < value).clamp(1, 255);
                let (low, high) = (curve[upper - 1], curve[upper]);
                let fraction = if high > low {
                    ((value - low) / (high - low)).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                (upper as f32 - 1.0 + fraction) / 255.0
            }
        }
    }

    fn approximates(&self, other: &Self) -> bool {
        let close = |left: &[f32], right: &[f32]| {
            left.iter()
                .zip(right)
                .all(|(left, right)| (left - right).abs() <= 2e-3)
        };
        close(self.to_xyz.as_flattened(), other.to_xyz.as_flattened())
            && close(self.curves.as_flattened(), other.curves.as_flattened())
    }
}

pub struct Conversion<'a> {
    from: &'a Profile,
    to: &'a Profile,
    matrix: Matrix,
}

impl<'a> Conversion<'a> {
    pub fn new(from: &'a Profile, to: &'a Profile) -> Option<Self> {
        (from != to).then(|| Self {
            from,
            to,
            matrix: multiply(&invert(&to.to_xyz), &from.to_xyz),
        })
    }

    pub fn rgb(&self, rgb: [u8; 3]) -> [u8; 3] {
        let linear: [f32; 3] =
            from_fn(|channel| self.from.curves[channel][usize::from(rgb[channel])]);
        from_fn(|row| {
            let value = self.matrix[row]
                .iter()
                .zip(linear)
                .map(|(m, v)| m * v)
                .sum();
            encode(&self.to.curves[row], value)
        })
    }

    pub fn rgb_f32(&self, rgb: [f32; 3]) -> [f32; 3] {
        let linear: [f32; 3] = from_fn(|channel| self.from.decode(channel, rgb[channel]));
        from_fn(|row| {
            let value = self.matrix[row]
                .iter()
                .zip(linear)
                .map(|(m, v)| m * v)
                .sum();
            self.to.encode(row, value)
        })
    }

    pub fn rgba(&self, pixels: &mut [u8]) {
        const BATCH: usize = 64;
        let mut r = [0.0_f32; BATCH];
        let mut g = [0.0_f32; BATCH];
        let mut b = [0.0_f32; BATCH];
        for batch in pixels.chunks_mut(BATCH * 4) {
            let count = batch.len() / 4;
            for (index, pixel) in batch.as_chunks::<4>().0.iter().enumerate() {
                r[index] = self.from.curves[0][usize::from(pixel[0])];
                g[index] = self.from.curves[1][usize::from(pixel[1])];
                b[index] = self.from.curves[2][usize::from(pixel[2])];
            }
            simd::matrix3x3_f32_slice(
                &mut r[..count],
                &mut g[..count],
                &mut b[..count],
                &self.matrix,
            );
            for (index, pixel) in batch.as_chunks_mut::<4>().0.iter_mut().enumerate() {
                pixel[0] = encode(&self.to.curves[0], r[index]);
                pixel[1] = encode(&self.to.curves[1], g[index]);
                pixel[2] = encode(&self.to.curves[2], b[index]);
            }
        }
    }

    pub fn pixmap(&self, pixmap: &Pixmap) -> Pixmap {
        let mut converted = pixmap.clone();
        let mut unpremul = [0_u8; 1024];
        for (src, dst) in pixmap
            .data_as_u8_slice()
            .chunks(1024)
            .zip(converted.data_as_u8_slice_mut().chunks_mut(1024))
        {
            let len = src.len();
            simd::unpremultiply_rgba8_bytes(src, &mut unpremul[..len]);
            self.rgba(&mut unpremul[..len]);
            simd::premultiply_rgba8_bytes(&unpremul[..len], dst);
        }
        converted
    }

    pub fn convert_premul_f32_slice(&self, pixels: &mut [f32]) {
        let analytic_from = matches!(self.from.transfer, Transfer::Srgb | Transfer::Linear);
        let analytic_to = matches!(self.to.transfer, Transfer::Srgb | Transfer::Linear);
        let converted = if analytic_from && analytic_to {
            simd::convert_premul_f32_analytic(
                pixels,
                self.from.transfer == Transfer::Srgb,
                self.to.transfer == Transfer::Srgb,
                &self.matrix,
            )
        } else {
            0
        };
        for pixel in pixels[converted * 4..].as_chunks_mut::<4>().0 {
            let alpha = pixel[3];
            let [red, green, blue, _] = if alpha == 0.0 {
                [0.0; 4]
            } else {
                [pixel[0] / alpha, pixel[1] / alpha, pixel[2] / alpha, alpha]
            };
            let [red, green, blue] = self.rgb_f32([red, green, blue]);
            pixel[0] = red * alpha;
            pixel[1] = green * alpha;
            pixel[2] = blue * alpha;
        }
    }
}

pub struct CmykProfile {
    grid: usize,
    inputs: Vec<Vec<f32>>,
    table: Vec<f32>,
    outputs: Vec<Vec<f32>>,
    lab: bool,
    wide: bool,
}

impl CmykProfile {
    pub fn from_icc(data: &[u8]) -> Option<Self> {
        let lab = match data.get(16..24)? {
            b"CMYKLab " => true,
            b"CMYKXYZ " => false,
            _ => return None,
        };
        let tag = icc_tag(data, b"A2B0")?;
        if tag.get(8..10)? != [4, 3] {
            return None;
        }
        let grid = usize::from(*tag.get(10)?);
        let (wide, input_entries, output_entries, mut offset) = match tag.get(..4)? {
            b"mft1" => (false, 256, 256, 48),
            b"mft2" => (
                true,
                usize::from(read_u16(tag, 48)?),
                usize::from(read_u16(tag, 50)?),
                52,
            ),
            _ => return None,
        };
        if grid < 2 || input_entries < 2 || output_entries < 2 {
            return None;
        }
        let mut values = |count: usize| {
            let table = (0..count)
                .map(|index| {
                    if wide {
                        Some(f32::from(read_u16(tag, offset + index * 2)?) / 65535.0)
                    } else {
                        Some(f32::from(*tag.get(offset + index)?) / 255.0)
                    }
                })
                .collect::<Option<Vec<_>>>();
            offset += count * if wide { 2 } else { 1 };
            table
        };
        let inputs = (0..4)
            .map(|_| values(input_entries))
            .collect::<Option<Vec<_>>>()?;
        let table = values(grid.pow(4) * 3)?;
        let outputs = (0..3)
            .map(|_| values(output_entries))
            .collect::<Option<Vec<_>>>()?;
        Some(Self {
            grid,
            inputs,
            table,
            outputs,
            lab,
            wide,
        })
    }

    #[allow(
        clippy::cast_precision_loss,
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss
    )]
    pub fn to_display_p3(&self, ink: [f32; 4]) -> [u8; 3] {
        let positions: [f32; 4] = from_fn(|channel| {
            sample(&self.inputs[channel], ink[channel].clamp(0.0, 1.0)) * (self.grid - 1) as f32
        });
        let mut pcs = [0.0; 3];
        for corner in 0..16_usize {
            let mut weight = 1.0;
            let mut index = 0;
            for (channel, position) in positions.iter().enumerate() {
                let low = (*position as usize).min(self.grid - 2);
                let fraction = position - low as f32;
                let high = (corner >> (3 - channel)) & 1;
                weight *= if high == 1 { fraction } else { 1.0 - fraction };
                index = index * self.grid + low + high;
            }
            for (component, value) in pcs.iter_mut().enumerate() {
                *value += weight * self.table[index * 3 + component];
            }
        }
        let [x, y, z]: [f32; 3] =
            from_fn(|component| sample(&self.outputs[component], pcs[component].clamp(0.0, 1.0)));
        let color = if self.lab && self.wide {
            let opponent = |value: f32| value * 65535.0 / 256.0 - 128.0;
            AbsoluteColor::new(
                ColorSpace::Lab,
                x * 65535.0 / 652.8,
                opponent(y),
                opponent(z),
                1.0,
            )
        } else if self.lab {
            let opponent = |value: f32| value * 255.0 - 128.0;
            AbsoluteColor::new(ColorSpace::Lab, x * 100.0, opponent(y), opponent(z), 1.0)
        } else {
            let [x, y, z] = [x, y, z].map(|value| value * 65535.0 / 32768.0);
            AbsoluteColor::new(ColorSpace::XyzD50, x, y, z, 1.0)
        };
        let [red, green, blue, _] = *color.to_color_space(ColorSpace::DisplayP3).raw_components();
        [red, green, blue].map(channel)
    }
}
