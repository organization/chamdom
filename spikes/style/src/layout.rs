use chamdom::{Kind, NodeId};
use style::dom::TElement;
use style::properties::ComputedValues;
use style::servo_arc::Arc;
use stylo_taffy::{StyleFlags, TaffyStyloStyle};
use taffy::{
    AvailableSpace, Cache, CacheTree, Display, Layout, LayoutBlockContainer, LayoutContainingBlock,
    LayoutFlexboxContainer, LayoutInput, LayoutOutput, LayoutPartialTree, RoundTree, Size,
    TraversePartialTree, TraverseTree, compute_block_layout, compute_cached_layout,
    compute_flexbox_layout, compute_hidden_layout, compute_leaf_layout, compute_root_layout,
    round_layout,
};

use crate::document::Document;
use crate::stylo::Element;

type Style = TaffyStyloStyle<Arc<ComputedValues>>;

pub struct LayoutTree<'a> {
    document: &'a Document,
    caches: Vec<Cache>,
    unrounded: Vec<Layout>,
    rounded: Vec<Layout>,
    hoisted: Vec<Vec<taffy::NodeId>>,
}

fn slot(node: taffy::NodeId) -> usize {
    usize::try_from(u64::from(node)).expect("node ids fit in usize")
}

fn dom(node: taffy::NodeId) -> NodeId {
    NodeId::new(u32::try_from(u64::from(node)).expect("node ids fit in u32"))
        .expect("node ids are non-zero")
}

fn taffy_id(node: NodeId) -> taffy::NodeId {
    taffy::NodeId::from(u64::from(node.get()))
}

impl<'a> LayoutTree<'a> {
    pub fn compute(document: &'a Document, viewport: Size<f32>) -> Self {
        let len = document
            .tree
            .descendants(document.root)
            .map(|node| node.get() as usize)
            .max()
            .unwrap_or(0)
            + 1;
        let mut tree = Self {
            document,
            caches: (0..len).map(|_| Cache::new()).collect(),
            unrounded: vec![Layout::new(); len],
            rounded: vec![Layout::new(); len],
            hoisted: vec![Vec::new(); len],
        };
        let root = taffy_id(document.document_element());
        compute_root_layout(
            &mut tree,
            root,
            Size {
                width: AvailableSpace::Definite(viewport.width),
                height: AvailableSpace::Definite(viewport.height),
            },
        );
        round_layout(&mut tree, root);
        tree
    }

    pub fn layout(&self, node: NodeId) -> Layout {
        self.rounded[node.get() as usize]
    }

    fn computed(&self, node: taffy::NodeId) -> Arc<ComputedValues> {
        Element::of(self.document, dom(node))
            .expect("laid out nodes are elements")
            .borrow_data()
            .expect("laid out elements are styled")
            .styles
            .primary()
            .clone()
    }

    fn style(&self, node: taffy::NodeId) -> Style {
        TaffyStyloStyle::new(self.computed(node), StyleFlags::empty())
    }

    fn children(&self, parent: taffy::NodeId) -> Vec<taffy::NodeId> {
        let tree = &self.document.tree;
        std::iter::successors(tree.first_child(dom(parent)), |&node| {
            tree.next_sibling(node)
        })
        .filter(|&node| tree.kind(node) == Kind::Element)
        .map(taffy_id)
        .collect()
    }
}

impl TraversePartialTree for LayoutTree<'_> {
    type ChildIter<'b>
        = std::vec::IntoIter<taffy::NodeId>
    where
        Self: 'b;

    fn child_ids(&self, parent: taffy::NodeId) -> Self::ChildIter<'_> {
        self.children(parent).into_iter()
    }

    fn child_count(&self, parent: taffy::NodeId) -> usize {
        self.children(parent).len()
    }

    fn get_child_id(&self, parent: taffy::NodeId, index: usize) -> taffy::NodeId {
        self.children(parent)[index]
    }
}

impl TraverseTree for LayoutTree<'_> {}

impl CacheTree for LayoutTree<'_> {
    fn cache_get(&mut self, node: taffy::NodeId, input: &LayoutInput) -> Option<LayoutOutput> {
        self.caches[slot(node)].get(input)
    }

    fn cache_store(&mut self, node: taffy::NodeId, input: &LayoutInput, output: LayoutOutput) {
        self.caches[slot(node)].store(input, output);
    }

    fn cache_clear(&mut self, node: taffy::NodeId) {
        self.caches[slot(node)].clear();
    }
}

impl LayoutPartialTree for LayoutTree<'_> {
    type CoreContainerStyle<'b>
        = Style
    where
        Self: 'b;
    type CustomIdent = style::Atom;

    fn get_core_container_style(&self, node: taffy::NodeId) -> Self::CoreContainerStyle<'_> {
        self.style(node)
    }

    fn set_unrounded_layout(&mut self, node: taffy::NodeId, layout: &Layout) {
        self.unrounded[slot(node)] = *layout;
    }

    fn compute_child_layout(&mut self, node: taffy::NodeId, inputs: LayoutInput) -> LayoutOutput {
        compute_cached_layout(self, node, inputs, |tree, node, inputs| {
            let display = stylo_taffy::convert::display(tree.computed(node).get_box().display);
            match display {
                Display::Flex => compute_flexbox_layout(tree, node, inputs),
                Display::None => compute_hidden_layout(tree, node),
                _ if tree.child_count(node) == 0 => {
                    let style = tree.style(node);
                    compute_leaf_layout(inputs, &style, |_, _| 0.0, |_, _| Size::ZERO)
                }
                _ => compute_block_layout(tree, node, inputs, None),
            }
        })
    }
}

impl LayoutContainingBlock for LayoutTree<'_> {
    type OofItemStyle<'b>
        = Style
    where
        Self: 'b;

    fn get_oof_item_style(&self, node: taffy::NodeId) -> Self::OofItemStyle<'_> {
        self.style(node)
    }

    fn clear_hoisted_children(&mut self, node: taffy::NodeId) {
        self.hoisted[slot(node)].clear();
    }

    fn add_hoisted_children(&mut self, node: taffy::NodeId, hoisted: &[taffy::NodeId]) {
        self.hoisted[slot(node)].extend_from_slice(hoisted);
    }
}

impl LayoutFlexboxContainer for LayoutTree<'_> {
    type FlexboxContainerStyle<'b>
        = Style
    where
        Self: 'b;
    type FlexboxItemStyle<'b>
        = Style
    where
        Self: 'b;

    fn get_flexbox_container_style(&self, node: taffy::NodeId) -> Self::FlexboxContainerStyle<'_> {
        self.style(node)
    }

    fn get_flexbox_child_style(&self, child: taffy::NodeId) -> Self::FlexboxItemStyle<'_> {
        self.style(child)
    }
}

impl LayoutBlockContainer for LayoutTree<'_> {
    type BlockContainerStyle<'b>
        = Style
    where
        Self: 'b;
    type BlockItemStyle<'b>
        = Style
    where
        Self: 'b;

    fn get_block_container_style(&self, node: taffy::NodeId) -> Self::BlockContainerStyle<'_> {
        self.style(node)
    }

    fn get_block_child_style(&self, child: taffy::NodeId) -> Self::BlockItemStyle<'_> {
        self.style(child)
    }
}

impl RoundTree for LayoutTree<'_> {
    fn get_unrounded_layout(&self, node: taffy::NodeId) -> Layout {
        self.unrounded[slot(node)]
    }

    fn set_final_layout(&mut self, node: taffy::NodeId, layout: &Layout) {
        self.rounded[slot(node)] = *layout;
    }

    fn is_out_of_flow(&self, node: taffy::NodeId) -> bool {
        self.computed(node)
            .get_box()
            .position
            .is_absolutely_positioned()
    }

    fn hoisted_child_count(&self, node: taffy::NodeId) -> usize {
        self.hoisted[slot(node)].len()
    }

    fn get_hoisted_child_id(&self, node: taffy::NodeId, index: usize) -> taffy::NodeId {
        self.hoisted[slot(node)][index]
    }
}
