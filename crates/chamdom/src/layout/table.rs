use std::collections::HashMap;

use html5ever::local_name;
use style::Atom;
use style::OwnedSlice;
use style::computed_values::border_collapse::T as BorderCollapse;
use style::computed_values::box_sizing::T as BoxSizing;
use style::properties::{ComputedValues, StyleBuilder};
use style::servo_arc::Arc;
use style::values::CustomIdent;
use style::values::computed::SelfAlignment;
use style::values::computed::length::NonNegativeLengthPercentageOrNormal;
use style::values::computed::{
    BorderStyle, CSSPixelLength, GridLine, GridTemplateComponent, Length, LengthPercentage, Size,
};
use style::values::generics::NonNegative;
use style::values::generics::grid::{TrackBreadth, TrackList, TrackListValue, TrackSize};
use style::values::generics::length::GenericLengthPercentageOrNormal;
use style::values::specified::align::AlignFlags;
use style::values::specified::box_::{Display, DisplayInside, DisplayOutside};

use super::unsigned_attribute;
use crate::tree::{NodeId, NodeType, Tree};

type Styles = HashMap<NodeId, Arc<ComputedValues>>;

const MAX_SPAN: usize = 1000;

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
                    let rows = self.layout_children(child).into_iter().filter(|&row| {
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
        captions: usize,
    ) -> Arc<ComputedValues> {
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
            let mut row_tracks: Vec<_> = (0..captions).map(|_| auto()).collect();
            row_tracks.push(fixed(0.0));
            row_tracks.extend((0..rows).map(|_| auto()));
            row_tracks.push(fixed(0.0));
            template_rows = Some(list(row_tracks));
        }
        self.derived_style(document, style, |builder| {
            builder.mutate_box().set_display(if inline {
                Display::InlineGrid
            } else {
                Display::Grid
            });
            let position = builder.mutate_position();
            position.set_grid_template_columns(list(columns));
            if let Some(template_rows) = template_rows {
                position.set_grid_template_rows(template_rows);
            }
            position.set_column_gap(spacing(horizontal));
            position.set_row_gap(spacing(vertical));
            if style.get_position().width == Size::Auto {
                position.set_width(Size::FitContent);
            }
        })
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

    pub(super) fn emulate_tables(&self, document: NodeId, styles: &mut Styles) {
        let tables: Vec<NodeId> = styles
            .iter()
            .filter(|(_, style)| style.get_box().display.inside() == DisplayInside::Table)
            .map(|(&node, _)| node)
            .collect();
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
            let offset = captions.len() + edge;
            let span = columns + 2 * edge;
            self.derive_parts(document, styles, &captions, |builder, index| {
                let position = builder.mutate_position();
                position.set_grid_row_start(line(index + 1, false));
                position.set_grid_row_end(line(1, true));
                position.set_grid_column_start(line(1, false));
                position.set_grid_column_end(line(span, true));
            });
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
            self.derive_parts(document, styles, &cells, |builder, index| {
                let placement = &placements[index];
                let position = builder.mutate_position();
                position.set_grid_row_start(line(offset + placement.row + 1, false));
                position.set_grid_row_end(line(placement.rows, true));
                position.set_grid_column_start(line(placement.column + 1 + edge, false));
                position.set_grid_column_end(line(placement.columns, true));
            });
            let widths = Self::column_widths(&placements, columns, styles);
            let derived = self.table_style(
                document,
                &style,
                &widths,
                spacing_px,
                rows.len(),
                captions.len(),
            );
            styles.insert(table, derived);
        }
    }
}
