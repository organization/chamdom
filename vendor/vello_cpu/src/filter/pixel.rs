// Copyright 2025 the Vello Authors
// SPDX-License-Identifier: Apache-2.0 OR MIT

//! Filter primitives that recompute each pixel from its own color or from a small neighborhood:
//! color matrices, component transfer functions and convolution kernels.

use alloc::vec::Vec;
use vello_common::filter_effects::{ConvolutionKernel, TransferFunction};
use vello_common::peniko::color::PremulRgba8;
use vello_common::pixmap::Pixmap;

fn unpremultiply(pixel: PremulRgba8) -> [f32; 4] {
    let alpha = f32::from(pixel.a) / 255.0;
    if alpha == 0.0 {
        return [0.0; 4];
    }
    [
        f32::from(pixel.r) / 255.0 / alpha,
        f32::from(pixel.g) / 255.0 / alpha,
        f32::from(pixel.b) / 255.0 / alpha,
        alpha,
    ]
}

fn premultiply([red, green, blue, alpha]: [f32; 4]) -> PremulRgba8 {
    let alpha = alpha.clamp(0.0, 1.0);
    let channel = |value: f32| (value.clamp(0.0, 1.0) * alpha * 255.0 + 0.5) as u8;
    PremulRgba8 {
        r: channel(red),
        g: channel(green),
        b: channel(blue),
        a: (alpha * 255.0 + 0.5) as u8,
    }
}

/// Apply an `feColorMatrix` matrix (four rows of five values) to unpremultiplied colors.
pub(crate) fn color_matrix(pixmap: &mut Pixmap, matrix: &[f32; 20]) {
    for pixel in pixmap.data_mut() {
        let color = unpremultiply(*pixel);
        let row = |index: usize| {
            let row = &matrix[index * 5..index * 5 + 5];
            row[0] * color[0] + row[1] * color[1] + row[2] * color[2] + row[3] * color[3] + row[4]
        };
        *pixel = premultiply([row(0), row(1), row(2), row(3)]);
    }
    pixmap.recompute_may_have_transparency();
}

fn transfer(function: &TransferFunction, value: f32) -> f32 {
    match function {
        TransferFunction::Identity => value,
        TransferFunction::Table { values } if values.is_empty() => value,
        TransferFunction::Table { values } => {
            let segments = (values.len() - 1) as f32;
            let position = value.clamp(0.0, 1.0) * segments;
            let index = (position as usize).min(values.len() - 1);
            let next = values.get(index + 1).copied().unwrap_or(values[index]);
            values[index] + (position - index as f32) * (next - values[index])
        }
        TransferFunction::Discrete { values } if values.is_empty() => value,
        TransferFunction::Discrete { values } => {
            let index = (value.clamp(0.0, 1.0) * values.len() as f32) as usize;
            values[index.min(values.len() - 1)]
        }
        TransferFunction::Linear { slope, intercept } => slope * value + intercept,
        TransferFunction::Gamma {
            amplitude,
            exponent,
            offset,
        } => amplitude * value.powf(*exponent) + offset,
    }
}

/// Apply `feComponentTransfer` functions to the unpremultiplied channels.
pub(crate) fn component_transfer(pixmap: &mut Pixmap, functions: [Option<&TransferFunction>; 4]) {
    for pixel in pixmap.data_mut() {
        let mut color = unpremultiply(*pixel);
        for (value, function) in color.iter_mut().zip(functions) {
            if let Some(function) = function {
                *value = transfer(function, *value);
            }
        }
        *pixel = premultiply(color);
    }
    pixmap.recompute_may_have_transparency();
}

/// Apply a square `feConvolveMatrix` kernel centered on each pixel, duplicating edge pixels.
pub(crate) fn convolve(pixmap: &mut Pixmap, kernel: &ConvolutionKernel) {
    let size = kernel.size as usize;
    if size == 0 || kernel.values.len() != size * size || kernel.divisor == 0.0 {
        return;
    }
    let (width, height) = (usize::from(pixmap.width()), usize::from(pixmap.height()));
    let source: Vec<[f32; 4]> = pixmap
        .data()
        .iter()
        .map(|pixel| [pixel.r, pixel.g, pixel.b, pixel.a].map(|value| f32::from(value) / 255.0))
        .collect();
    let target = size / 2;
    for (index, pixel) in pixmap.data_mut().iter_mut().enumerate() {
        let (x, y) = (index % width, index / width);
        let mut sum = [0.0; 4];
        for row in 0..size {
            for column in 0..size {
                let sample_x = (x + column).saturating_sub(target).min(width - 1);
                let sample_y = (y + row).saturating_sub(target).min(height - 1);
                let weight = kernel.values[(size - 1 - row) * size + (size - 1 - column)];
                for (total, value) in sum.iter_mut().zip(source[sample_y * width + sample_x]) {
                    *total += weight * value;
                }
            }
        }
        let original = source[index];
        let alpha = if kernel.preserve_alpha {
            original[3]
        } else {
            (sum[3] / kernel.divisor + kernel.bias).clamp(0.0, 1.0)
        };
        let channel = |total: f32| {
            let value = total / kernel.divisor + kernel.bias * alpha;
            (value.clamp(0.0, alpha) * 255.0 + 0.5) as u8
        };
        *pixel = PremulRgba8 {
            r: channel(sum[0]),
            g: channel(sum[1]),
            b: channel(sum[2]),
            a: (alpha * 255.0 + 0.5) as u8,
        };
    }
    pixmap.recompute_may_have_transparency();
}
