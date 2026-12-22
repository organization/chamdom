use rustc_hash::{FxHashMap, FxHashSet};

use app_units::Au;
use html5ever::local_name;
use style::Atom;
use style::OwnedSlice;
use style::computed_values::border_collapse::T as BorderCollapse;
use style::computed_values::box_sizing::T as BoxSizing;
use style::computed_values::caption_side::T as CaptionSide;
use style::properties::{ComputedValues, StyleBuilder};
use style::servo_arc::Arc;
use style::values::CustomIdent;
use style::values::computed::Percentage;
use style::values::computed::SelfAlignment;
use style::values::computed::length::NonNegativeLengthPercentageOrNormal;
use style::values::computed::{
    BorderSideWidth, BorderStyle, CSSPixelLength, Clear, ContainerType, Float, GridLine,
    GridTemplateComponent, Inset, Length, LengthPercentage, MaxSize, Overflow, PositionProperty,
    Size, ZIndex,
};
use style::values::generics::NonNegative;
use style::values::generics::grid::{TrackBreadth, TrackList, TrackListValue, TrackSize};
use style::values::generics::length::GenericLengthPercentageOrNormal;
use style::values::generics::transform::{Rotate, Scale, Transform, Translate};
use style::values::specified::align::AlignFlags;
use style::values::specified::box_::{Display, DisplayInside, DisplayOutside};

use super::replaced::unsigned_attribute;
use crate::tree::{NodeId, NodeType, Tree};

type Styles = FxHashMap<NodeId, Arc<ComputedValues>>;

const MAX_SPAN: usize = 1000;

pub(super) struct TableWrapper {
    pub(super) style: Arc<ComputedValues>,
    pub(super) before: Vec<NodeId>,
    pub(super) after: Vec<NodeId>,
}

struct Placement {
    cell: NodeId,
    row: usize,
    column: usize,
    rows: usize,
    columns: usize,
}

fn line(number: usize, span: bool) -> GridLine {
    GridLine {
        ident: CustomIdent(Atom::from("")),
        line_num: i32::try_from(number).unwrap_or(i32::MAX),
        is_span: span,
    }
}

fn spacing(px: f32) -> NonNegativeLengthPercentageOrNormal {
    GenericLengthPercentageOrNormal::LengthPercentage(NonNegative(LengthPercentage::new_length(
        Length::new(px),
    )))
}

impl Tree {
    fn table_part(&self, node: NodeId, styles: &Styles) -> Option<(DisplayInside, DisplayOutside)> {
        if self.node_type(node) != NodeType::Element {
            return None;
        }
        let display = styles.get(&node)?.get_box().display;
        Some((display.inside(), display.outside()))
    }

    fn table_rows(
        &self,
        table: NodeId,
        styles: &Styles,
        hidden: &mut Vec<NodeId>,
        others: &mut Vec<NodeId>,
    ) -> (Vec<NodeId>, Vec<NodeId>) {
        let mut head = Vec::new();
        let mut body = Vec::new();
        let mut foot = Vec::new();
        let mut captions = Vec::new();
        for child in self.layout_children(table) {
            match self.table_part(child, styles) {
                Some((DisplayInside::TableRow, _)) => body.push(child),
                Some((
                    inside @ (DisplayInside::TableRowGroup
                    | DisplayInside::TableHeaderGroup
                    | DisplayInside::TableFooterGroup),
                    _,
                )) => {
                    hidden.push(child);
                    let rows = self.layout_children(child).filter(|&row| {
                        matches!(
                            self.table_part(row, styles),
                            Some((DisplayInside::TableRow, _))
                        )
                    });
                    match inside {
                        DisplayInside::TableHeaderGroup => head.extend(rows),
                        DisplayInside::TableFooterGroup => foot.extend(rows),
                        _ => body.extend(rows),
                    }
                }
                Some((DisplayInside::TableColumn | DisplayInside::TableColumnGroup, _)) => {
                    hidden.push(child);
                }
                Some((_, DisplayOutside::TableCaption)) => captions.push(child),
                Some(_) => others.push(child),
                None => {}
            }
        }
        head.extend(body);
        head.extend(foot);
        (head, captions)
    }

    fn place_cells(&self, rows: &[NodeId], styles: &Styles) -> (Vec<Placement>, usize) {
        let mut placements = Vec::new();
        let mut occupied: Vec<Vec<bool>> = vec![Vec::new(); rows.len()];
        let mut width = 0;
        for (row_index, &row) in rows.iter().enumerate() {
            let mut column = 0;
            for cell in self.layout_children(row) {
                if !matches!(
                    self.table_part(cell, styles),
                    Some((DisplayInside::TableCell, _))
                ) {
                    continue;
                }
                while occupied[row_index].get(column).copied().unwrap_or(false) {
                    column += 1;
                }
                let colspan = local_name!("colspan");
                let rowspan = local_name!("rowspan");
                let span = |name: &html5ever::LocalName| {
                    unsigned_attribute(self, cell, name)
                        .and_then(|value| usize::try_from(value).ok())
                        .unwrap_or(1)
                };
                let columns = span(&colspan).clamp(1, MAX_SPAN);
                let requested = span(&rowspan).min(65534);
                let rows_spanned = if requested == 0 {
                    rows.len() - row_index
                } else {
                    requested
                }
                .clamp(1, rows.len() - row_index);
                for taken in &mut occupied[row_index..row_index + rows_spanned] {
                    if taken.len() < column + columns {
                        taken.resize(column + columns, false);
                    }
                    taken[column..column + columns].fill(true);
                }
                placements.push(Placement {
                    cell,
                    row: row_index,
                    column,
                    rows: rows_spanned,
                    columns,
                });
                column += columns;
                width = width.max(column);
            }
        }
        (placements, width)
    }

    fn column_widths(
        placements: &[Placement],
        columns: usize,
        styles: &Styles,
    ) -> Vec<Option<f32>> {
        let mut widths = vec![None; columns];
        for placement in placements.iter().filter(|placement| placement.columns == 1) {
            let style = &styles[&placement.cell];
            let Size::LengthPercentage(width) = &style.get_position().width else {
                continue;
            };
            let Some(width) = width.0.to_length() else {
                continue;
            };
            let padding = style.get_padding();
            let border = style.get_border();
            let side =
                |style: BorderStyle, width: f32| if style.none_or_hidden() { 0.0 } else { width };
            let extra = if style.get_position().box_sizing == BoxSizing::BorderBox {
                0.0
            } else {
                [&padding.padding_left, &padding.padding_right]
                    .iter()
                    .filter_map(|side| side.0.to_length())
                    .map(CSSPixelLength::px)
                    .sum::<f32>()
                    + side(
                        border.border_left_style,
                        border.border_left_width.0.to_f32_px(),
                    )
                    + side(
                        border.border_right_style,
                        border.border_right_width.0.to_f32_px(),
                    )
            };
            let slot = &mut widths[placement.column];
            *slot = Some(slot.unwrap_or(0.0_f32).max(width.px() + extra));
        }
        widths
    }

    fn table_style(
        &self,
        document: NodeId,
        style: &ComputedValues,
        widths: &[Option<f32>],
        spacing_px: Option<(f32, f32)>,
        rows: usize,
    ) -> (Arc<ComputedValues>, Arc<ComputedValues>) {
        let inline = style.get_box().display.outside() == DisplayOutside::Inline;
        let fixed = |px: f32| {
            TrackListValue::TrackSize(TrackSize::Breadth(TrackBreadth::Breadth(
                LengthPercentage::new_length(Length::new(px)),
            )))
        };
        let auto = || TrackListValue::TrackSize(TrackSize::Breadth(TrackBreadth::Auto));
        let list = |values: Vec<TrackListValue<LengthPercentage, i32>>| {
            let names = vec![OwnedSlice::default(); values.len() + 1];
            GridTemplateComponent::TrackList(Box::new(TrackList {
                auto_repeat_index: usize::MAX,
                values: OwnedSlice::from(values),
                line_names: OwnedSlice::from(names),
            }))
        };
        let mut columns: Vec<_> = widths
            .iter()
            .map(|width| width.map_or_else(auto, fixed))
            .collect();
        let (horizontal, vertical) = spacing_px.unwrap_or((0.0, 0.0));
        let mut template_rows = None;
        if spacing_px.is_some() {
            columns.insert(0, fixed(0.0));
            columns.push(fixed(0.0));
            let mut row_tracks = vec![fixed(0.0)];
            row_tracks.extend((0..rows).map(|_| auto()));
            row_tracks.push(fixed(0.0));
            template_rows = Some(list(row_tracks));
        }
        let width = &style.get_position().width;
        let relative = matches!(width, Size::LengthPercentage(value) if value.0.has_percentage());
        let height = &style.get_position().height;
        let relative_height =
            matches!(height, Size::LengthPercentage(value) if value.0.has_percentage());
        let wrapper = self.derived_style(document, style, |builder| {
            builder.mutate_box().set_display(if inline {
                Display::InlineBlock
            } else {
                Display::FlowRoot
            });
            builder.reset_padding_struct();
            builder.reset_border_struct();
            builder.set_container_type(ContainerType::NORMAL);
            builder.set_overflow_x(Overflow::Visible);
            builder.set_overflow_y(Overflow::Visible);
            let position = builder.mutate_position();
            if !relative_height {
                position.set_height(Size::auto());
            }
            position.set_min_width(Size::auto());
            position.set_max_width(MaxSize::none());
            position.set_min_height(Size::auto());
            position.set_max_height(MaxSize::none());
            if !relative {
                position.set_width(Size::FitContent);
            }
        });
        let grid = self.derived_style(document, style, |builder| {
            builder.mutate_box().set_display(Display::Grid);
            builder.reset_margin_struct();
            builder.set_position(PositionProperty::Static);
            builder.set_float(Float::None);
            builder.set_clear(Clear::None);
            builder.set_transform(Transform::none());
            builder.set_rotate(Rotate::None);
            builder.set_scale(Scale::None);
            builder.set_translate(Translate::None);
            builder.set_container_type(ContainerType::NORMAL);
            if style.get_inherited_table().border_collapse == BorderCollapse::Collapse {
                let border = builder.mutate_border();
                let half = |width: &BorderSideWidth| BorderSideWidth(Au(width.0.0 / 2));
                border.set_border_top_width(half(&border.border_top_width));
                border.set_border_right_width(half(&border.border_right_width));
                border.set_border_bottom_width(half(&border.border_bottom_width));
                border.set_border_left_width(half(&border.border_left_width));
            }
            let position = builder.mutate_position();
            position.set_top(Inset::auto());
            position.set_right(Inset::auto());
            position.set_bottom(Inset::auto());
            position.set_left(Inset::auto());
            position.set_z_index(ZIndex::auto());
            position.set_grid_template_columns(list(columns));
            if let Some(template_rows) = template_rows {
                position.set_grid_template_rows(template_rows);
            }
            position.set_column_gap(spacing(horizontal));
            position.set_row_gap(spacing(vertical));
            if relative || *width == Size::Auto {
                position.set_width(Size::Auto);
            }
            if relative_height {
                position.set_height(Size::LengthPercentage(NonNegative(
                    LengthPercentage::new_percent(Percentage(1.0)),
                )));
                position.set_box_sizing(BoxSizing::BorderBox);
            }
        });
        (wrapper, grid)
    }

    fn derive_parts(
        &self,
        document: NodeId,
        styles: &mut Styles,
        parts: &[NodeId],
        edit: impl Fn(&mut StyleBuilder<'_>, usize),
    ) {
        for (index, part) in parts.iter().enumerate() {
            let style = styles[part].clone();
            let derived = self.derived_style(document, &style, |builder| edit(builder, index));
            styles.insert(*part, derived);
        }
    }

    pub(super) fn emulate_tables(
        &self,
        document: NodeId,
        styles: &mut Styles,
    ) -> FxHashMap<NodeId, TableWrapper> {
        let mut wrappers = FxHashMap::default();
        let mut tables: Vec<NodeId> = styles
            .iter()
            .filter(|(_, style)| style.get_box().display.inside() == DisplayInside::Table)
            .map(|(&node, _)| node)
            .collect();
        tables.sort_by_cached_key(|&table| self.inclusive_ancestors(table).count());
        let mut placed = FxHashSet::default();
        for table in tables {
            let mut hidden = Vec::new();
            let mut others = Vec::new();
            let (rows, captions) = self.table_rows(table, styles, &mut hidden, &mut others);
            let (placements, columns) = self.place_cells(&rows, styles);
            let style = styles[&table].clone();
            let inherited = style.get_inherited_table();
            let spacing_px = (!placements.is_empty()
                && inherited.border_collapse == BorderCollapse::Separate)
                .then(|| {
                    (
                        inherited.border_spacing.0.width.0.px(),
                        inherited.border_spacing.0.height.0.px(),
                    )
                });
            let edge = usize::from(spacing_px.is_some());
            let columns = columns.max(1);
            let offset = edge;
            self.derive_parts(document, styles, &others, |builder, _| {
                builder
                    .mutate_position()
                    .set_align_self(SelfAlignment(AlignFlags::START));
            });
            let (columns_hidden, groups): (Vec<NodeId>, Vec<NodeId>) =
                hidden.into_iter().partition(|&node| {
                    matches!(
                        self.table_part(node, styles),
                        Some((
                            DisplayInside::TableColumn | DisplayInside::TableColumnGroup,
                            _
                        ))
                    )
                });
            self.derive_parts(document, styles, &columns_hidden, |builder, _| {
                builder.mutate_box().set_display(Display::None);
            });
            self.derive_parts(document, styles, &groups, |builder, _| {
                builder.mutate_box().set_display(Display::Contents);
            });
            self.derive_parts(document, styles, &rows, |builder, _| {
                builder.mutate_box().set_display(Display::Contents);
            });
            let cells: Vec<NodeId> = placements.iter().map(|placement| placement.cell).collect();
            placed.extend(cells.iter().copied());
            self.derive_parts(document, styles, &cells, |builder, index| {
                let placement = &placements[index];
                let position = builder.mutate_position();
                position.set_grid_row_start(line(offset + placement.row + 1, false));
                position.set_grid_row_end(line(placement.rows, true));
                position.set_grid_column_start(line(placement.column + 1 + edge, false));
                position.set_grid_column_end(line(placement.columns, true));
            });
            let widths = Self::column_widths(&placements, columns, styles);
            let (wrapper, grid) =
                self.table_style(document, &style, &widths, spacing_px, rows.len());
            styles.insert(table, grid);
            let (after, before): (Vec<NodeId>, Vec<NodeId>) =
                captions.into_iter().partition(|caption| {
                    styles[caption].get_inherited_table().caption_side == CaptionSide::Bottom
                });
            wrappers.insert(
                table,
                TableWrapper {
                    style: wrapper,
                    before,
                    after,
                },
            );
        }
        let orphans: Vec<NodeId> = styles
            .iter()
            .filter(|(node, style)| {
                style.get_box().display.inside() == DisplayInside::TableCell
                    && style.get_position().width == Size::Auto
                    && !placed.contains(*node)
            })
            .map(|(&node, _)| node)
            .collect();
        self.derive_parts(document, styles, &orphans, |builder, _| {
            builder.mutate_position().set_width(Size::FitContent);
        });
        wrappers
    }
}
