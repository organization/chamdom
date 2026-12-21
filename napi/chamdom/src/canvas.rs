use std::borrow::Cow;

use chamdom::canvas::kurbo::{Affine, BezPath, Point, Rect, Vec2};
use chamdom::canvas::peniko::Fill;
use chamdom::canvas::text::FontSpec;
use chamdom::canvas::{
    Bitmap, CanvasPath, Color, Context2D, GradientShape, NumberProperty, Paint, PathError, Profile,
    Shared, StringProperty, TextOptions, color,
};
use chamdom::{NodeId, Tree};
use napi::bindgen_prelude::{
    Buffer, Env, Float32Array, Float64Array, Uint8Array, Uint8ClampedArray,
};
use napi_derive::napi;

use crate::{sync_external_memory, with, write_back};

const PATH_FLAG: u32 = 1 << 31;

fn current_color(tree: &mut Tree, element: u32) -> Color {
    NodeId::new(element)
        .filter(|&element| tree.is_connected(element))
        .and_then(|element| tree.computed_value(element, "color", None))
        .and_then(|value| color::parse(&value, Color::BLACK))
        .unwrap_or(Color::BLACK)
}

#[napi(catch_unwind)]
pub fn color_well_value(value: String, alpha: bool, display_p3: bool) -> String {
    color::color_well_value(&value, alpha, display_p3)
}

fn with_context<R: Default>(handle: u32, f: impl FnOnce(&mut Context2D, &mut Shared) -> R) -> R {
    with(|tree| {
        tree.canvases
            .context(handle)
            .map_or_else(R::default, |(context, shared)| f(context, shared))
    })
}

fn with_path<R: Default>(target: u32, f: impl FnOnce(&mut CanvasPath, Affine) -> R) -> R {
    if target & PATH_FLAG != 0 {
        with(|tree| {
            tree.canvases
                .shared
                .path_mut(target & !PATH_FLAG)
                .map_or_else(R::default, |path| f(path, Affine::IDENTITY))
        })
    } else {
        with_context(target, |context, _| {
            let transform = context.transform();
            f(&mut context.path, transform)
        })
    }
}

fn path_status(result: Result<(), PathError>) -> i32 {
    match result {
        Ok(()) => 0,
        Err(PathError::IndexSize) => 1,
        Err(PathError::Range) => 2,
    }
}

fn rule(value: u32) -> Fill {
    if value == 1 {
        Fill::EvenOdd
    } else {
        Fill::NonZero
    }
}

fn affine(values: [f64; 6]) -> Affine {
    Affine::new(values)
}

fn explicit_path(transform: Affine, shared: &Shared, path: u32) -> Option<BezPath> {
    shared.path(path).map(|path| path.transformed(transform))
}

fn device_path<'a>(context: &'a Context2D, shared: &Shared, path: u32) -> Option<Cow<'a, BezPath>> {
    if path == 0 {
        Some(Cow::Borrowed(context.current_path()))
    } else {
        explicit_path(context.transform(), shared, path).map(Cow::Owned)
    }
}

#[napi(catch_unwind)]
pub fn canvas_create(
    env: &Env,
    width: u32,
    height: u32,
    color_space: u32,
    float: Option<bool>,
) -> u32 {
    with(|tree| {
        let handle = tree.canvases.create(
            width,
            height,
            Profile::predefined(color_space),
            float.unwrap_or(false),
        );
        sync_external_memory(*env, tree);
        handle
    })
}

#[napi(catch_unwind)]
pub fn canvas_set_opaque(handle: u32) {
    with_context(handle, |context, _| context.set_opaque());
}

#[napi(catch_unwind)]
pub fn canvas_is_float(handle: u32) -> bool {
    with_context(handle, |context, _| context.is_float())
}

#[napi(catch_unwind)]
pub fn canvas_release(env: &Env, handle: u32) {
    with(|tree| {
        tree.canvases.release(handle);
        sync_external_memory(*env, tree);
    });
}

#[napi(catch_unwind)]
pub fn canvas_resize(env: &Env, handle: u32, width: u32, height: u32) {
    with(|tree| {
        tree.canvases.resize(handle, width, height);
        sync_external_memory(*env, tree);
    });
}

#[napi(catch_unwind)]
pub fn canvas_reset(handle: u32) {
    with_context(handle, |context, _| context.reset());
}

#[napi(catch_unwind)]
pub fn canvas_clear_bitmap(handle: u32) {
    with_context(handle, |context, _| context.clear_bitmap());
}

#[napi(catch_unwind)]
pub fn canvas_save(handle: u32) {
    with_context(handle, |context, _| context.save());
}

#[napi(catch_unwind)]
pub fn canvas_restore(handle: u32) {
    with_context(handle, |context, _| context.restore());
}

#[napi(catch_unwind)]
pub fn canvas_get_transform(env: &Env, handle: u32, mut out: Float64Array) -> napi::Result<()> {
    // SAFETY: JS is blocked on this synchronous call, so nothing else touches the buffer.
    let slots = unsafe { out.as_mut() };
    let coefficients = with_context(handle, |context, _| context.transform().as_coeffs());
    for (slot, value) in slots.iter_mut().zip(coefficients) {
        *slot = value;
    }
    write_back(env, &mut out)
}

#[napi(catch_unwind)]
#[allow(clippy::many_single_char_names)]
pub fn canvas_set_transform(handle: u32, a: f64, b: f64, c: f64, d: f64, e: f64, f: f64) {
    with_context(handle, |context, _| {
        context.set_transform(affine([a, b, c, d, e, f]));
    });
}

#[napi(catch_unwind)]
#[allow(clippy::many_single_char_names)]
pub fn canvas_transform(handle: u32, a: f64, b: f64, c: f64, d: f64, e: f64, f: f64) {
    with_context(handle, |context, _| {
        context.multiply_transform(affine([a, b, c, d, e, f]));
    });
}

#[napi(catch_unwind)]
pub fn canvas_number(handle: u32, property: u32) -> f64 {
    NumberProperty::from_index(property).map_or(0.0, |property| {
        with_context(handle, |context, _| context.number(property))
    })
}

#[napi(catch_unwind)]
pub fn canvas_set_number(handle: u32, property: u32, value: f64) {
    if let Some(property) = NumberProperty::from_index(property) {
        with_context(handle, |context, _| context.set_number(property, value));
    }
}

#[napi(catch_unwind)]
pub fn canvas_string(handle: u32, property: u32) -> String {
    StringProperty::from_index(property).map_or_else(String::new, |property| {
        with_context(handle, |context, _| context.string(property))
    })
}

#[napi(catch_unwind)]
pub fn canvas_set_filter(handle: u32, ops: Float64Array, colors: Vec<String>, element: u32) {
    with(|tree| {
        let current = current_color(tree, element);
        if let Some((context, _)) = tree.canvases.context(handle) {
            context.set_filter(&ops, &colors, current);
        }
    });
}

#[napi(catch_unwind)]
pub fn canvas_begin_layer(handle: u32, ops: Float64Array, colors: Vec<String>, element: u32) {
    with(|tree| {
        let current = current_color(tree, element);
        if let Some((context, _)) = tree.canvases.context(handle) {
            context.begin_layer(&ops, &colors, current);
        }
    });
}

#[napi(catch_unwind)]
pub fn canvas_end_layer(handle: u32) {
    with_context(handle, |context, _| context.end_layer());
}

#[napi(catch_unwind)]
pub fn canvas_set_string(handle: u32, property: u32, value: String, element: u32) {
    let Some(property) = StringProperty::from_index(property) else {
        return;
    };
    with(|tree| {
        let current = current_color(tree, element);
        if let Some((context, _)) = tree.canvases.context(handle) {
            context.set_string(property, &value, current);
        }
    });
}

#[napi(catch_unwind)]
pub fn canvas_paint_color(handle: u32, stroke: bool) -> Option<String> {
    with_context(handle, |context, _| match context.paint(stroke) {
        Paint::Color(color) => Some(color.serialize()),
        _ => None,
    })
}

#[napi(catch_unwind)]
pub fn canvas_set_color(handle: u32, stroke: bool, value: String, element: u32) -> bool {
    with(|tree| {
        let current = current_color(tree, element);
        let Some(parsed) = color::parse(&value, current) else {
            return false;
        };
        if let Some((context, _)) = tree.canvases.context(handle) {
            context.set_paint(stroke, Paint::Color(parsed));
        }
        true
    })
}

#[napi(catch_unwind)]
pub fn canvas_set_gradient(handle: u32, stroke: bool, gradient: u32) {
    with_context(handle, |context, _| {
        context.set_paint(stroke, Paint::Gradient(gradient));
    });
}

#[napi(catch_unwind)]
pub fn canvas_set_pattern(handle: u32, stroke: bool, pattern: u32) {
    with_context(handle, |context, _| {
        context.set_paint(stroke, Paint::Pattern(pattern));
    });
}

#[napi(catch_unwind)]
pub fn canvas_line_dash(handle: u32) -> Vec<f64> {
    with_context(handle, |context, _| context.line_dash().to_vec())
}

#[napi(catch_unwind)]
pub fn canvas_set_line_dash(handle: u32, segments: Float64Array) {
    with_context(handle, |context, _| context.set_line_dash(&segments));
}

#[napi(catch_unwind)]
pub fn canvas_begin_path(handle: u32) {
    with_context(handle, |context, _| context.path.clear());
}

#[napi(catch_unwind)]
pub fn path_move_to(target: u32, x: f64, y: f64) {
    with_path(target, |path, transform| path.move_to(transform, x, y));
}

#[napi(catch_unwind)]
pub fn path_line_to(target: u32, x: f64, y: f64) {
    with_path(target, |path, transform| path.line_to(transform, x, y));
}

#[napi(catch_unwind)]
pub fn path_quadratic_curve_to(target: u32, cpx: f64, cpy: f64, x: f64, y: f64) {
    with_path(target, |path, transform| {
        path.quadratic_curve_to(transform, Point::new(cpx, cpy), Point::new(x, y));
    });
}

#[napi(catch_unwind)]
pub fn path_bezier_curve_to(target: u32, controls: Float64Array, x: f64, y: f64) {
    if controls.len() < 4 {
        return;
    }
    let controls = [
        Point::new(controls[0], controls[1]),
        Point::new(controls[2], controls[3]),
    ];
    with_path(target, |path, transform| {
        path.bezier_curve_to(transform, controls, Point::new(x, y));
    });
}

#[napi(catch_unwind)]
pub fn path_close(target: u32) {
    with_path(target, |path, _| path.close_path());
}

#[napi(catch_unwind)]
pub fn path_rect(target: u32, x: f64, y: f64, width: f64, height: f64) {
    with_path(target, |path, transform| {
        path.rect(transform, x, y, width, height);
    });
}

#[napi(catch_unwind)]
pub fn path_round_rect(target: u32, rect: Float64Array, radii: Float64Array) -> i32 {
    if rect.len() < 4 || radii.len() < 8 {
        return 0;
    }
    let rect = [rect[0], rect[1], rect[2], rect[3]];
    let radii = [
        Vec2::new(radii[0], radii[1]),
        Vec2::new(radii[2], radii[3]),
        Vec2::new(radii[4], radii[5]),
        Vec2::new(radii[6], radii[7]),
    ];
    with_path(target, |path, transform| {
        path_status(path.round_rect(transform, rect, &radii))
    })
}

#[napi(catch_unwind)]
pub fn path_ellipse(target: u32, values: Float64Array, anticlockwise: bool) -> i32 {
    if values.len() < 7 {
        return 0;
    }
    with_path(target, |path, transform| {
        path_status(path.ellipse(
            transform,
            Point::new(values[0], values[1]),
            Vec2::new(values[2], values[3]),
            values[4],
            (values[5], values[6]),
            anticlockwise,
        ))
    })
}

#[napi(catch_unwind)]
pub fn path_arc_to(target: u32, x1: f64, y1: f64, x2: f64, y2: f64, radius: f64) -> i32 {
    with_path(target, |path, transform| {
        path_status(path.arc_to(transform, Point::new(x1, y1), Point::new(x2, y2), radius))
    })
}

#[napi(catch_unwind)]
pub fn path2d_create(source: u32, svg: Option<String>) -> u32 {
    with(|tree| {
        let shared = &mut tree.canvases.shared;
        let mut path = CanvasPath::default();
        if source != 0 {
            if let Some(existing) = shared.path(source) {
                path = existing.clone();
            }
        } else if let Some(svg) = svg {
            path.add_svg(&svg);
        }
        shared.create_path(path) | PATH_FLAG
    })
}

#[napi(catch_unwind)]
pub fn path2d_release(target: u32) {
    with(|tree| tree.canvases.shared.release_path(target & !PATH_FLAG));
}

#[napi(catch_unwind)]
pub fn path2d_add_path(target: u32, source: u32, matrix: Float64Array) {
    if matrix.len() < 6 {
        return;
    }
    let transform = affine([
        matrix[0], matrix[1], matrix[2], matrix[3], matrix[4], matrix[5],
    ]);
    with(|tree| {
        let shared = &mut tree.canvases.shared;
        let Some(source) = shared.path(source & !PATH_FLAG).cloned() else {
            return;
        };
        if let Some(path) = shared.path_mut(target & !PATH_FLAG) {
            path.add_path(&source, transform);
        }
    });
}

#[napi(catch_unwind)]
pub fn canvas_fill(handle: u32, path: u32, fill_rule: u32) {
    with_context(handle, |context, shared| {
        let path = path & !PATH_FLAG;
        if path == 0 {
            context.fill_current(shared, rule(fill_rule));
        } else if let Some(device) = explicit_path(context.transform(), shared, path) {
            context.fill_path(shared, &device, rule(fill_rule));
        }
    });
}

#[napi(catch_unwind)]
pub fn canvas_stroke(handle: u32, path: u32) {
    with_context(handle, |context, shared| {
        let path = path & !PATH_FLAG;
        if path == 0 {
            context.stroke_current(shared);
        } else if let Some(device) = explicit_path(context.transform(), shared, path) {
            context.stroke_path(shared, &device);
        }
    });
}

#[napi(catch_unwind)]
pub fn canvas_clip(handle: u32, path: u32, fill_rule: u32) {
    with_context(handle, |context, shared| {
        let path = path & !PATH_FLAG;
        if path == 0 {
            context.clip_current(rule(fill_rule));
        } else if let Some(device) = explicit_path(context.transform(), shared, path) {
            context.clip(&device, rule(fill_rule));
        }
    });
}

#[napi(catch_unwind)]
pub fn canvas_is_point_in_path(handle: u32, path: u32, x: f64, y: f64, fill_rule: u32) -> bool {
    with_context(handle, |context, shared| {
        device_path(context, shared, path & !PATH_FLAG).is_some_and(|device| {
            Context2D::is_point_in_path(&device, Point::new(x, y), rule(fill_rule))
        })
    })
}

#[napi(catch_unwind)]
pub fn canvas_is_point_in_stroke(handle: u32, path: u32, x: f64, y: f64) -> bool {
    with_context(handle, |context, shared| {
        device_path(context, shared, path & !PATH_FLAG)
            .is_some_and(|device| context.is_point_in_stroke(&device, Point::new(x, y)))
    })
}

#[napi(catch_unwind)]
pub fn canvas_rect(handle: u32, kind: u32, x: f64, y: f64, width: f64, height: f64) {
    with_context(handle, |context, shared| match kind {
        0 => context.fill_rect(shared, x, y, width, height),
        1 => context.stroke_rect(shared, x, y, width, height),
        _ => context.clear_rect(x, y, width, height),
    });
}

#[napi(catch_unwind)]
pub fn gradient_create(kind: u32, values: Float64Array) -> u32 {
    let value = |index: usize| values.get(index).copied().unwrap_or(0.0);
    let shape = match kind {
        0 => GradientShape::Linear(
            Point::new(value(0), value(1)),
            Point::new(value(2), value(3)),
        ),
        1 => GradientShape::Radial(
            Point::new(value(0), value(1)),
            value(2),
            Point::new(value(3), value(4)),
            value(5),
        ),
        _ => GradientShape::Conic(Point::new(value(1), value(2)), value(0)),
    };
    with(|tree| tree.canvases.shared.create_gradient(shape))
}

#[napi(catch_unwind)]
pub fn gradient_add_stop(gradient: u32, offset: f64, value: String, element: u32) -> bool {
    with(|tree| {
        let current = current_color(tree, element);
        let Some(parsed) = color::parse(&value, current) else {
            return false;
        };
        tree.canvases.shared.add_stop(gradient, offset, parsed);
        true
    })
}

#[napi(catch_unwind)]
pub fn gradient_release(gradient: u32) {
    with(|tree| tree.canvases.shared.release_gradient(gradient));
}

#[napi(catch_unwind)]
pub fn pattern_create(env: &Env, image: u32, repetition: String) -> u32 {
    with(|tree| {
        let shared = &mut tree.canvases.shared;
        let handle = shared
            .image(image)
            .map_or(0, |image| shared.create_pattern(image, &repetition));
        if handle != 0 {
            sync_external_memory(*env, tree);
        }
        handle
    })
}

#[napi(catch_unwind)]
pub fn pattern_set_transform(pattern: u32, matrix: Float64Array) {
    if matrix.len() < 6 {
        return;
    }
    let transform = affine([
        matrix[0], matrix[1], matrix[2], matrix[3], matrix[4], matrix[5],
    ]);
    with(|tree| {
        tree.canvases
            .shared
            .set_pattern_transform(pattern, transform);
    });
}

#[napi(catch_unwind)]
pub fn pattern_release(env: &Env, pattern: u32) {
    with(|tree| {
        tree.canvases.shared.release_pattern(pattern);
        sync_external_memory(*env, tree);
    });
}

#[napi(catch_unwind)]
pub fn image_from_canvas(env: &Env, handle: u32) -> u32 {
    with(|tree| {
        let image = tree
            .canvases
            .snapshot(handle)
            .map_or(0, |image| tree.canvases.shared.add_image(image));
        if image != 0 {
            sync_external_memory(*env, tree);
        }
        image
    })
}

#[napi(catch_unwind)]
pub fn image_from_rgba(
    env: &Env,
    data: Uint8Array,
    width: u32,
    height: u32,
    color_space: u32,
) -> u32 {
    let (Ok(width), Ok(height)) = (usize::try_from(width), usize::try_from(height)) else {
        return 0;
    };
    chamdom::canvas::image::from_rgba(width, height, &data).map_or(0, |pixmap| {
        let image = Bitmap::new(pixmap, Profile::predefined(color_space));
        with(|tree| {
            let handle = tree.canvases.shared.add_image(image);
            sync_external_memory(*env, tree);
            handle
        })
    })
}

#[napi(catch_unwind)]
pub fn image_from_rgba_f32(
    env: &Env,
    data: Float32Array,
    width: u32,
    height: u32,
    color_space: u32,
) -> u32 {
    let (Ok(w), Ok(h)) = (u16::try_from(width), u16::try_from(height)) else {
        return 0;
    };
    chamdom::canvas::image::from_rgba_f32(usize::from(w), usize::from(h), &data)
        .and_then(|pixels| Bitmap::from_float(w, h, pixels, Profile::predefined(color_space)))
        .map_or(0, |image| {
            with(|tree| {
                let handle = tree.canvases.shared.add_image(image);
                sync_external_memory(*env, tree);
                handle
            })
        })
}

#[napi(catch_unwind)]
pub fn image_decode(env: &Env, bytes: Uint8Array) -> Vec<u32> {
    with(|tree| {
        let added = tree.canvases.shared.add_encoded_image(&bytes);
        sync_external_memory(*env, tree);
        added
            .and_then(|(handle, width, height)| {
                Some(vec![
                    handle,
                    u32::try_from(width).ok()?,
                    u32::try_from(height).ok()?,
                ])
            })
            .unwrap_or_default()
    })
}

#[napi(catch_unwind)]
pub fn media_probe(bytes: Uint8Array) -> Vec<f64> {
    chamdom::media::probe(&bytes).map_or_else(Vec::new, |info| {
        let mut values = vec![
            info.duration,
            f64::from(info.width),
            f64::from(info.height),
            f64::from(info.audio_tracks),
            f64::from(info.video_tracks),
        ];
        values.extend(info.text_tracks.iter().map(|kind| f64::from(*kind as u8)));
        values
    })
}

#[napi(catch_unwind)]
pub fn image_bitmap(
    env: &Env,
    image: u32,
    values: Float64Array,
    flip: bool,
    smoothing: bool,
    untagged: bool,
) -> u32 {
    if values.len() < 6 {
        return 0;
    }
    let source = Rect::new(
        values[0],
        values[1],
        values[0] + values[2],
        values[1] + values[3],
    );
    with(|tree| {
        let Some(image) = tree.canvases.shared.image(image) else {
            return 0;
        };
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let mut bitmap = image.resample(
            source,
            (values[4] as u32, values[5] as u32),
            flip,
            smoothing,
        );
        if untagged {
            bitmap.profile = Profile::srgb();
        }
        let handle = tree.canvases.shared.add_image(bitmap);
        sync_external_memory(*env, tree);
        handle
    })
}

#[napi(catch_unwind)]
pub fn image_clone(env: &Env, image: u32) -> u32 {
    with(|tree| {
        let handle = tree.canvases.shared.clone_image(image).unwrap_or(0);
        sync_external_memory(*env, tree);
        handle
    })
}

#[napi(catch_unwind)]
pub fn image_size(env: &Env, image: u32) -> Vec<u32> {
    with(|tree| {
        let size = tree
            .canvases
            .shared
            .image(image)
            .map_or_else(Vec::new, |image| {
                vec![
                    u32::from(image.pixmap.width()),
                    u32::from(image.pixmap.height()),
                ]
            });
        sync_external_memory(*env, tree);
        size
    })
}

#[napi(catch_unwind)]
pub fn image_release(env: &Env, image: u32) {
    with(|tree| {
        tree.canvases.shared.release_image(image);
        sync_external_memory(*env, tree);
    });
}

#[napi(catch_unwind)]
pub fn canvas_draw_image(env: &Env, handle: u32, image: u32, values: Float64Array) {
    if values.len() < 8 {
        return;
    }
    let source = Rect::new(
        values[0],
        values[1],
        values[0] + values[2],
        values[1] + values[3],
    );
    let destination = Rect::new(
        values[4],
        values[5],
        values[4] + values[6],
        values[5] + values[7],
    );
    with(|tree| {
        let Some(image) = tree.canvases.shared.image(image) else {
            return;
        };
        sync_external_memory(*env, tree);
        if let Some((context, _)) = tree.canvases.context(handle) {
            context.draw_image(&image, source, destination);
        }
    });
}

#[napi(catch_unwind)]
#[allow(clippy::cast_possible_truncation)]
pub fn canvas_get_image_data(
    env: &Env,
    handle: u32,
    x: f64,
    y: f64,
    mut out: Uint8ClampedArray,
    width: u32,
    color_space: u32,
) -> napi::Result<()> {
    // SAFETY: JS is blocked on this synchronous call, so nothing else touches the buffer.
    let pixels = unsafe { out.as_mut() };
    let profile = Profile::predefined(color_space);
    with_context(handle, |context, _| {
        context.get_image_data((x as i64, y as i64), width.max(1), &profile, pixels);
    });
    write_back(env, &mut out)
}

#[napi(catch_unwind)]
#[allow(clippy::cast_possible_truncation)]
pub fn canvas_get_image_data_f32(
    env: &Env,
    handle: u32,
    x: f64,
    y: f64,
    mut out: Float32Array,
    width: u32,
    color_space: u32,
) -> napi::Result<()> {
    // SAFETY: JS is blocked on this synchronous call, so nothing else touches the buffer.
    let pixels = unsafe { out.as_mut() };
    let profile = Profile::predefined(color_space);
    with_context(handle, |context, _| {
        context.get_image_data_f32((x as i64, y as i64), width.max(1), &profile, pixels);
    });
    write_back(env, &mut out)
}

#[napi(catch_unwind)]
#[allow(clippy::cast_possible_truncation)]
pub fn canvas_put_image_data_f32(
    handle: u32,
    data: Float32Array,
    width: u32,
    color_space: u32,
    values: Float64Array,
) {
    if values.len() < 6 {
        return;
    }
    let value = |index: usize| values[index] as i64;
    let profile = Profile::predefined(color_space);
    with_context(handle, |context, _| {
        context.put_image_data_f32(
            &data,
            width,
            &profile,
            (value(0), value(1)),
            (value(2), value(3), value(4), value(5)),
        );
    });
}

#[napi(catch_unwind)]
#[allow(clippy::cast_possible_truncation)]
pub fn canvas_put_image_data(
    handle: u32,
    data: Uint8ClampedArray,
    width: u32,
    color_space: u32,
    values: Float64Array,
) {
    if values.len() < 6 {
        return;
    }
    let value = |index: usize| values[index] as i64;
    let profile = Profile::predefined(color_space);
    with_context(handle, |context, _| {
        context.put_image_data(
            &data,
            width,
            &profile,
            (value(0), value(1)),
            (value(2), value(3), value(4), value(5)),
        );
    });
}

#[napi(catch_unwind)]
pub fn canvas_png(handle: u32) -> Buffer {
    with_context(handle, |context, _| context.png()).into()
}

#[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
fn text_settings(family: String, values: &[f64]) -> (FontSpec, TextOptions) {
    let value = |index: usize| values.get(index).copied().unwrap_or(0.0);
    let font = FontSpec {
        family,
        size: value(0) as f32,
        weight: value(1) as f32,
        style: value(2) as u32,
        stretch: value(3) as f32,
        kerning: value(9) == 0.0,
        fonts: value(10) as u32,
    };
    let mut options = TextOptions::from_indices(
        value(4) as u32,
        value(5) as u32,
        value(6) != 0.0,
        (value(7) as f32, value(8) as f32),
    );
    if values.len() > 12 {
        options.cluster = Some((value(11) as usize, value(12) as usize));
    }
    (font, options)
}

#[napi(catch_unwind)]
pub fn canvas_fill_text(
    handle: u32,
    text: String,
    position: Float64Array,
    family: String,
    values: Float64Array,
    stroke: bool,
) {
    if position.len() < 3 {
        return;
    }
    let (font, options) = text_settings(family, &values);
    with_context(handle, |context, shared| {
        context.fill_text(
            shared,
            &text,
            Point::new(position[0], position[1]),
            position[2],
            &font,
            &options,
            stroke,
        );
    });
}

#[napi(catch_unwind)]
pub fn canvas_measure_text(text: String, family: String, values: Float64Array) -> Vec<f64> {
    let (font, options) = text_settings(family, &values);
    Context2D::measure_text(&text, &font, &options).to_vec()
}

#[napi(catch_unwind)]
pub fn canvas_query_text(
    text: String,
    family: String,
    values: Float64Array,
    kind: u32,
    first: f64,
    second: f64,
) -> Vec<f64> {
    let (font, options) = text_settings(family, &values);
    Context2D::query_text(&text, &font, &options, kind, (first, second))
}

fn matrix(values: &[f64]) -> Option<[f64; 16]> {
    values.try_into().ok()
}

#[napi(catch_unwind)]
pub fn drawable_set_transform(element: u32, values: Option<Float64Array>) {
    let transform = values.as_deref().and_then(matrix);
    if let Some(element) = NodeId::new(element) {
        with(|tree| tree.set_element_transform(element, transform));
    }
}

#[napi(catch_unwind)]
pub fn drawable_transform(element: u32) -> Vec<f64> {
    with(|tree| {
        NodeId::new(element)
            .and_then(|element| tree.element_transform(element))
            .map(Vec::from)
            .unwrap_or_default()
    })
}

#[napi(catch_unwind)]
pub fn drawable_set_clip(element: u32, values: Option<Float64Array>) {
    let clip = values
        .as_deref()
        .and_then(|values| <[f64; 4]>::try_from(values).ok());
    if let Some(element) = NodeId::new(element) {
        with(|tree| tree.set_element_clip(element, clip));
    }
}

#[napi(catch_unwind)]
pub fn drawable_raise(canvas: u32, element: u32, preserve: bool) {
    if let (Some(canvas), Some(element)) = (NodeId::new(canvas), NodeId::new(element)) {
        with(|tree| tree.raise_drawable(canvas, element, preserve));
    }
}

#[napi(catch_unwind)]
pub fn drawable_remove(canvas: u32, element: u32) {
    if let (Some(canvas), Some(element)) = (NodeId::new(canvas), NodeId::new(element)) {
        with(|tree| tree.remove_drawable(canvas, element));
    }
}

#[napi(catch_unwind)]
pub fn drawable_set_image(element: u32, image: u32, clean: bool) {
    if let Some(element) = NodeId::new(element) {
        with(|tree| tree.set_drawable_image(element, (image != 0).then_some((image, clean))));
    }
}

#[napi(catch_unwind)]
pub fn drawable_set_context(element: u32, context: u32, clean: bool) {
    if let Some(element) = NodeId::new(element) {
        with(|tree| {
            tree.set_drawable_context(element, (context != 0).then_some((context, clean)));
        });
    }
}

#[napi(catch_unwind)]
pub fn drawable_set_source(element: u32, url: Option<String>) {
    if let Some(element) = NodeId::new(element) {
        with(|tree| tree.set_drawable_source(element, url));
    }
}

#[napi(catch_unwind)]
pub fn drawable_set_frame(element: u32, document: u32, clean: bool) {
    if let Some(element) = NodeId::new(element) {
        with(|tree| {
            tree.set_drawable_frame(
                element,
                NodeId::new(document).map(|document| (document, clean)),
            );
        });
    }
}

#[napi(catch_unwind)]
pub fn drawable_set_css_image(env: &Env, document: u32, url: String, image: u32, clean: bool) {
    let Some(document) = NodeId::new(document) else {
        return;
    };
    with(|tree| {
        let bitmap = tree.canvases.shared.image(image);
        sync_external_memory(*env, tree);
        tree.set_css_image(document, url, bitmap.map(|bitmap| (bitmap, clean)));
    });
}

#[napi(catch_unwind)]
pub fn drawable_canvases(document: u32) -> Vec<u32> {
    with(|tree| {
        NodeId::new(document).map_or_else(Vec::new, |document| {
            tree.drawable_canvases(document)
                .into_iter()
                .map(NodeId::get)
                .collect()
        })
    })
}

#[napi(catch_unwind)]
pub fn canvas_generation(handle: u32) -> u32 {
    with(|tree| tree.canvases.generation(handle))
}

#[napi(catch_unwind)]
pub fn canvas_drawables(canvas: u32) -> Vec<u32> {
    with(|tree| {
        NodeId::new(canvas).map_or_else(Vec::new, |canvas| {
            tree.canvas_drawables(canvas)
                .into_iter()
                .map(NodeId::get)
                .collect()
        })
    })
}

#[napi(object)]
pub struct DrawablePaint {
    pub handle: u32,
    pub width: f64,
    pub height: f64,
    pub fingerprint: f64,
    pub missing: Vec<String>,
    pub canvases: Vec<u32>,
}

#[napi(catch_unwind)]
pub fn drawable_paint(element: u32) -> Option<DrawablePaint> {
    #[allow(clippy::cast_precision_loss)]
    with(|tree| {
        let (drawn, missing) = tree.paint_drawable(NodeId::new(element)?)?;
        Some(DrawablePaint {
            handle: drawn.handle,
            width: f64::from(drawn.width),
            height: f64::from(drawn.height),
            fingerprint: (drawn.fingerprint & ((1 << 52) - 1)) as f64,
            missing,
            canvases: drawn.canvases.into_iter().map(NodeId::get).collect(),
        })
    })
}

#[napi(catch_unwind)]
pub fn snapshot_size(handle: u32) -> Vec<f64> {
    with(|tree| {
        tree.snapshot_size(handle)
            .map(|(width, height)| vec![f64::from(width), f64::from(height)])
            .unwrap_or_default()
    })
}

#[napi(catch_unwind)]
pub fn snapshot_clone(handle: u32) -> u32 {
    with(|tree| tree.clone_snapshot(handle))
}

#[napi(catch_unwind)]
pub fn snapshot_release(handle: u32) {
    with(|tree| tree.release_snapshot(handle));
}

#[napi(catch_unwind)]
pub fn canvas_draw_snapshot(handle: u32, snapshot: u32, values: Float64Array) {
    if values.len() < 8 {
        return;
    }
    let source = Rect::new(
        values[0],
        values[1],
        values[0] + values[2],
        values[1] + values[3],
    );
    let destination = Rect::new(
        values[4],
        values[5],
        values[4] + values[6],
        values[5] + values[7],
    );
    with(|tree| tree.draw_snapshot(handle, snapshot, source, destination));
}
