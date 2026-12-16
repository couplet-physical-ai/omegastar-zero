//! The parsed storage body: a flat arena of elements (no recursion to build, walk or drop it).

#[derive(Debug, Default)]
pub(super) struct El {
    /// Lowercased tag name with its prefix (`ac:structured-macro`, `ri:page`, `p`).
    pub name: String,
    pub attrs: Vec<(String, String)>,
    pub kids: Vec<Kid>,
}

#[derive(Debug)]
pub(super) enum Kid {
    El(usize),
    Text(String),
}

/// Element 0 is the synthetic root holding the fragment.
#[derive(Debug)]
pub(super) struct Dom {
    pub els: Vec<El>,
}

static EMPTY: El = El {
    name: String::new(),
    attrs: Vec::new(),
    kids: Vec::new(),
};

/// Elements whose text never reaches the document.
const MUTE: &[&str] = &[
    "script",
    "style",
    "template",
    "ac:placeholder",
    "head",
    "title",
    "noscript",
    "svg",
];

impl Default for Dom {
    fn default() -> Dom {
        Dom {
            els: vec![El::default()],
        }
    }
}

impl Dom {
    pub(super) fn el(&self, i: usize) -> &El {
        self.els.get(i).unwrap_or(&EMPTY)
    }

    pub(super) fn name(&self, i: usize) -> &str {
        &self.el(i).name
    }

    pub(super) fn attr(&self, i: usize, name: &str) -> Option<&str> {
        self.el(i)
            .attrs
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }

    pub(super) fn kids(&self, i: usize) -> &[Kid] {
        &self.el(i).kids
    }

    /// Child elements in order.
    pub(super) fn child_els(&self, i: usize) -> impl Iterator<Item = usize> + '_ {
        self.kids(i).iter().filter_map(|k| match k {
            Kid::El(j) => Some(*j),
            Kid::Text(_) => None,
        })
    }

    pub(super) fn child(&self, i: usize, name: &str) -> Option<usize> {
        self.child_els(i).find(|&j| self.name(j) == name)
    }

    /// The first child element whose name starts with `prefix` (`ri:`).
    pub(super) fn child_prefixed(&self, i: usize, prefix: &str) -> Option<usize> {
        self.child_els(i)
            .find(|&j| self.name(j).starts_with(prefix))
    }

    /// The first descendant (pre-order) whose name matches `pred`, walked iteratively.
    pub(super) fn find(&self, i: usize, pred: &dyn Fn(&str) -> bool) -> Option<usize> {
        let mut stack: Vec<usize> = self.child_els(i).collect();
        stack.reverse();
        while let Some(j) = stack.pop() {
            if pred(self.name(j)) {
                return Some(j);
            }
            let start = stack.len();
            stack.extend(self.child_els(j));
            stack[start..].reverse();
        }
        None
    }

    /// All descendant text, `br` as a newline, muted elements skipped. Iterative: safe at any depth.
    pub(super) fn text(&self, i: usize) -> String {
        let mut out = String::new();
        let mut stack: Vec<std::slice::Iter<'_, Kid>> = vec![self.kids(i).iter()];
        while let Some(top) = stack.last_mut() {
            let Some(kid) = top.next() else {
                stack.pop();
                continue;
            };
            match kid {
                Kid::Text(t) => out.push_str(t),
                Kid::El(j) => self.descend(*j, &mut out, &mut stack),
            }
        }
        out
    }

    fn descend<'a>(
        &'a self,
        j: usize,
        out: &mut String,
        stack: &mut Vec<std::slice::Iter<'a, Kid>>,
    ) {
        let name = self.name(j);
        if name == "br" {
            out.push('\n');
        } else if !MUTE.contains(&name) {
            stack.push(self.kids(j).iter());
        }
    }
}
