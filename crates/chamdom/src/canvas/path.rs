use std::f64::consts::{FRAC_PI_2, PI, TAU};

use vello_cpu::kurbo::{Affine, Arc, BezPath, PathEl, Point, Vec2};

const TOLERANCE: f64 = 0.1;

#[derive(Clone, Default)]
pub struct CanvasPath {
    pub(crate) path: BezPath,
    current: Option<Point>,
    start: Point,
    open: bool,
}

#[derive(Debug, PartialEq, Eq)]
pub enum PathError {
    IndexSize,
    Range,
}

fn finite(values: &[f64]) -> bool {
    values.iter().all(|value| value.is_finite())
}

impl CanvasPath {
    pub fn is_empty(&self) -> bool {
        self.path.elements().is_empty()
    }

    pub fn clear(&mut self) {
        *self = Self::default();
    }

    pub fn last_point(&self) -> Option<Point> {
        self.current
    }

    fn emit_move(&mut self) {
        if !self.open {
            self.path.move_to(self.start);
            self.open = true;
        }
    }

    pub(crate) fn move_point(&mut self, point: Point) {
        self.start = point;
        self.current = Some(point);
        self.open = false;
    }

    pub(crate) fn line_point(&mut self, point: Point) {
        if self.current.is_none() {
            self.move_point(point);
            return;
        }
        self.emit_move();
        self.path.line_to(point);
        self.current = Some(point);
    }

    fn ensure_subpath(&mut self, point: Point) {
        if self.current.is_none() {
            self.move_point(point);
        }
    }

    pub fn move_to(&mut self, transform: Affine, x: f64, y: f64) {
        if finite(&[x, y]) {
            self.move_point(transform * Point::new(x, y));
        }
    }

    pub fn line_to(&mut self, transform: Affine, x: f64, y: f64) {
        if finite(&[x, y]) {
            self.line_point(transform * Point::new(x, y));
        }
    }

    pub fn quadratic_curve_to(&mut self, transform: Affine, control: Point, end: Point) {
        if !finite(&[control.x, control.y, end.x, end.y]) {
            return;
        }
        let control = transform * control;
        let end = transform * end;
        self.ensure_subpath(control);
        self.emit_move();
        self.path.quad_to(control, end);
        self.current = Some(end);
    }

    pub fn bezier_curve_to(&mut self, transform: Affine, controls: [Point; 2], end: Point) {
        let [first, second] = controls;
        if !finite(&[first.x, first.y, second.x, second.y, end.x, end.y]) {
            return;
        }
        let first = transform * first;
        let second = transform * second;
        let end = transform * end;
        self.ensure_subpath(first);
        self.emit_move();
        self.path.curve_to(first, second, end);
        self.current = Some(end);
    }

    pub fn close_path(&mut self) {
        if self.current.is_none() {
            return;
        }
        if self.open {
            self.path.close_path();
        }
        self.current = Some(self.start);
        self.open = false;
    }

    pub fn rect(&mut self, transform: Affine, x: f64, y: f64, width: f64, height: f64) {
        if !finite(&[x, y, width, height]) {
            return;
        }
        let corners = [
            Point::new(x, y),
            Point::new(x + width, y),
            Point::new(x + width, y + height),
            Point::new(x, y + height),
        ];
        self.move_point(transform * corners[0]);
        for corner in &corners[1..] {
            self.line_point(transform * *corner);
        }
        self.emit_move();
        self.path.close_path();
        self.move_point(transform * corners[0]);
    }

    pub fn round_rect(
        &mut self,
        transform: Affine,
        rect: [f64; 4],
        radii: &[Vec2; 4],
    ) -> Result<(), PathError> {
        let [x, y, width, height] = rect;
        if !finite(&rect) || radii.iter().any(|radius| !finite(&[radius.x, radius.y])) {
            return Ok(());
        }
        if radii.iter().any(|radius| radius.x < 0.0 || radius.y < 0.0) {
            return Err(PathError::Range);
        }
        let mut outline = CanvasPath::default();
        outline.round_rect_outline(rect, radii);
        if (width < 0.0) != (height < 0.0) {
            outline.path = outline.path.reverse_subpaths();
        }
        self.add_path(&outline, transform);
        self.move_point(transform * Point::new(x, y));
        Ok(())
    }

    fn round_rect_outline(&mut self, rect: [f64; 4], radii: &[Vec2; 4]) {
        let transform = Affine::IDENTITY;
        let [mut x, mut y, mut width, mut height] = rect;
        let [
            mut upper_left,
            mut upper_right,
            mut lower_right,
            mut lower_left,
        ] = *radii;
        if width < 0.0 {
            x += width;
            width = -width;
            std::mem::swap(&mut upper_left, &mut upper_right);
            std::mem::swap(&mut lower_left, &mut lower_right);
        }
        if height < 0.0 {
            y += height;
            height = -height;
            std::mem::swap(&mut upper_left, &mut lower_left);
            std::mem::swap(&mut upper_right, &mut lower_right);
        }
        let top = upper_left.x + upper_right.x;
        let right = upper_right.y + lower_right.y;
        let bottom = lower_right.x + lower_left.x;
        let left = upper_left.y + lower_left.y;
        let scale = [width / top, height / right, width / bottom, height / left]
            .into_iter()
            .filter(|value| value.is_finite())
            .fold(1.0_f64, f64::min);
        if scale < 1.0 {
            for radius in [
                &mut upper_left,
                &mut upper_right,
                &mut lower_right,
                &mut lower_left,
            ] {
                *radius *= scale;
            }
        }
        self.move_point(transform * Point::new(x + upper_left.x, y));
        self.line_point(transform * Point::new(x + width - upper_right.x, y));
        self.corner(
            transform,
            Point::new(x + width - upper_right.x, y + upper_right.y),
            upper_right,
            -FRAC_PI_2,
        );
        self.line_point(transform * Point::new(x + width, y + height - lower_right.y));
        self.corner(
            transform,
            Point::new(x + width - lower_right.x, y + height - lower_right.y),
            lower_right,
            0.0,
        );
        self.line_point(transform * Point::new(x + lower_left.x, y + height));
        self.corner(
            transform,
            Point::new(x + lower_left.x, y + height - lower_left.y),
            lower_left,
            FRAC_PI_2,
        );
        self.line_point(transform * Point::new(x, y + upper_left.y));
        self.corner(
            transform,
            Point::new(x + upper_left.x, y + upper_left.y),
            upper_left,
            PI,
        );
        self.emit_move();
        self.path.close_path();
    }

    fn corner(&mut self, transform: Affine, center: Point, radii: Vec2, start: f64) {
        if radii.x == 0.0 || radii.y == 0.0 {
            return;
        }
        self.append_arc(
            transform,
            &Arc {
                center,
                radii,
                start_angle: start,
                sweep_angle: FRAC_PI_2,
                x_rotation: 0.0,
            },
        );
    }

    fn append_arc(&mut self, transform: Affine, arc: &Arc) {
        self.emit_move();
        let mut end = None;
        for element in arc.append_iter(TOLERANCE) {
            let element = transform * element;
            if let PathEl::CurveTo(_, _, point) = element {
                end = Some(point);
            }
            self.path.push(element);
        }
        if let Some(end) = end {
            self.current = Some(end);
        }
    }

    pub fn arc(
        &mut self,
        transform: Affine,
        center: Point,
        radius: f64,
        angles: (f64, f64),
        anticlockwise: bool,
    ) -> Result<(), PathError> {
        self.ellipse(
            transform,
            center,
            Vec2::new(radius, radius),
            0.0,
            angles,
            anticlockwise,
        )
    }

    pub fn ellipse(
        &mut self,
        transform: Affine,
        center: Point,
        radii: Vec2,
        rotation: f64,
        (start, end): (f64, f64),
        anticlockwise: bool,
    ) -> Result<(), PathError> {
        if !finite(&[center.x, center.y, radii.x, radii.y, rotation, start, end]) {
            return Ok(());
        }
        if radii.x < 0.0 || radii.y < 0.0 {
            return Err(PathError::IndexSize);
        }
        let sweep = if anticlockwise {
            let sweep = (start - end).rem_euclid(TAU);
            if start - end >= TAU || (sweep == 0.0 && end > start) {
                -TAU
            } else {
                -sweep
            }
        } else {
            let sweep = (end - start).rem_euclid(TAU);
            if end - start >= TAU || (sweep == 0.0 && start > end) {
                TAU
            } else {
                sweep
            }
        };
        let arc = Arc {
            center,
            radii,
            start_angle: start,
            sweep_angle: sweep,
            x_rotation: rotation,
        };
        self.line_point(transform * point_on(&arc, start));
        if sweep == 0.0 {
            return Ok(());
        }
        if radii.x != 0.0 && radii.y != 0.0 {
            self.append_arc(transform, &arc);
        } else {
            self.line_point(transform * point_on(&arc, start + sweep));
        }
        Ok(())
    }

    #[allow(clippy::many_single_char_names)]
    pub fn arc_to(
        &mut self,
        transform: Affine,
        first: Point,
        second: Point,
        radius: f64,
    ) -> Result<(), PathError> {
        if !finite(&[first.x, first.y, second.x, second.y, radius]) {
            return Ok(());
        }
        if radius < 0.0 {
            return Err(PathError::IndexSize);
        }
        let Some(current) = self.current else {
            self.move_point(transform * first);
            return Ok(());
        };
        let start = if transform.determinant() == 0.0 {
            current
        } else {
            transform.inverse() * current
        };
        let a = start - first;
        let b = second - first;
        let cross = a.x * b.y - a.y * b.x;
        if start == first || first == second || radius == 0.0 || cross.abs() < 1e-12 {
            self.line_point(transform * first);
            return Ok(());
        }
        let a_length = a.hypot();
        let b_length = b.hypot();
        let a_unit = a / a_length;
        let b_unit = b / b_length;
        let angle = a_unit.dot(b_unit).clamp(-1.0, 1.0).acos();
        let distance = radius / (angle / 2.0).tan();
        let tangent_start = first + a_unit * distance;
        let tangent_end = first + b_unit * distance;
        let bisector = (a_unit + b_unit).normalize();
        let center = first + bisector * (radius / (angle / 2.0).sin());
        let start_angle = (tangent_start - center).atan2();
        let end_angle = (tangent_end - center).atan2();
        self.line_point(transform * tangent_start);
        let mut sweep = end_angle - start_angle;
        if cross > 0.0 {
            if sweep > 0.0 {
                sweep -= TAU;
            }
        } else if sweep < 0.0 {
            sweep += TAU;
        }
        self.append_arc(
            transform,
            &Arc {
                center,
                radii: Vec2::new(radius, radius),
                start_angle,
                sweep_angle: sweep,
                x_rotation: 0.0,
            },
        );
        Ok(())
    }

    pub fn add_path(&mut self, other: &CanvasPath, transform: Affine) {
        for element in other.path.elements() {
            let element = transform * *element;
            if let PathEl::MoveTo(point) = element {
                self.start = point;
            }
            self.path.push(element);
        }
        self.open = other.open;
        if let Some(current) = other.current {
            self.current = Some(transform * current);
            if !other.open {
                self.start = transform * other.start;
            }
        }
    }

    pub fn add_svg(&mut self, data: &str) {
        let parsed = BezPath::from_svg(data).ok().or_else(|| {
            data.char_indices()
                .filter(|(_, character)| {
                    character.is_ascii_alphabetic() && !matches!(character, 'e' | 'E')
                })
                .map(|(index, _)| index)
                .rev()
                .find_map(|end| BezPath::from_svg(&data[..end]).ok())
        });
        if let Some(parsed) = parsed {
            let mut path = CanvasPath::default();
            for element in parsed.elements() {
                match *element {
                    PathEl::MoveTo(point) => path.move_point(point),
                    PathEl::LineTo(point) => path.line_point(point),
                    PathEl::QuadTo(control, end) => {
                        path.quadratic_curve_to(Affine::IDENTITY, control, end);
                    }
                    PathEl::CurveTo(first, second, end) => {
                        path.bezier_curve_to(Affine::IDENTITY, [first, second], end);
                    }
                    PathEl::ClosePath => path.close_path(),
                }
            }
            self.add_path(&path, Affine::IDENTITY);
        }
    }

    pub fn transformed(&self, transform: Affine) -> BezPath {
        let mut path = self.path.clone();
        path.apply_affine(transform);
        path
    }
}

fn point_on(arc: &Arc, angle: f64) -> Point {
    let (sin, cos) = angle.sin_cos();
    let local = Point::new(arc.radii.x * cos, arc.radii.y * sin);
    arc.center + (Affine::rotate(arc.x_rotation) * local).to_vec2()
}
