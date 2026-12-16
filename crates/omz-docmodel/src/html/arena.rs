//! The parsed page: an arena of elements and text (element 0 is a synthetic root) and a read-only element view.
pub(super) const ROOT: usize = 0;

pub(super) enum DNode {
    Element {
        name: String,
        attrs: Vec<(String, String)>,
        children: Vec<usize>,
    },
    Text(String),
}

pub(super) struct Dom {
    nodes: Vec<DNode>,
}

/// A view of one element.
#[derive(Clone, Copy)]
pub(super) struct El<'a> {
    pub id: usize,
    pub name: &'a str,
    attrs: &'a [(String, String)],
}

impl<'a> El<'a> {
    pub(super) fn attr(&self, key: &str) -> Option<&'a str> {
        self.attrs
            .iter()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.as_str())
    }

    pub(super) fn classes(&self) -> impl Iterator<Item = &'a str> {
        self.attr("class").unwrap_or("").split_ascii_whitespace()
    }

    pub(super) fn has_class(&self, class: &str) -> bool {
        self.classes().any(|c| c == class)
    }

    /// The rest of the first class starting with `prefix`.
    pub(super) fn class_suffix(&self, prefix: &str) -> Option<&'a str> {
        self.classes().find_map(|c| c.strip_prefix(prefix))
    }
}

impl Dom {
    pub(super) fn from_nodes(nodes: Vec<DNode>) -> Dom {
        Dom { nodes }
    }

    pub(super) fn el(&self, id: usize) -> Option<El<'_>> {
        match self.nodes.get(id) {
            Some(DNode::Element { name, attrs, .. }) => Some(El { id, name, attrs }),
            _ => None,
        }
    }

    pub(super) fn text(&self, id: usize) -> Option<&str> {
        match self.nodes.get(id) {
            Some(DNode::Text(t)) => Some(t),
            _ => None,
        }
    }

    pub(super) fn children(&self, id: usize) -> &[usize] {
        match self.nodes.get(id) {
            Some(DNode::Element { children, .. }) => children,
            _ => &[],
        }
    }

    /// Child elements in order.
    pub(super) fn child_els(&self, id: usize) -> impl Iterator<Item = El<'_>> {
        self.children(id).iter().filter_map(|&c| self.el(c))
    }
}
