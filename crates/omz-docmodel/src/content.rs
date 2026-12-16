//! `ProseMirror` content expressions (`block+`, `paragraph block*`, `column{2,3}`, `(a | b)*`) compiled to an NFA.

use std::collections::HashSet;
use std::collections::VecDeque;
use std::mem;
const MAX_REPEAT: usize = 64;
const MAX_FILL_STEPS: usize = 256;

#[derive(Clone, Debug, PartialEq)]
enum Expr {
    Choice(Vec<Expr>),
    Seq(Vec<Expr>),
    Star(Box<Expr>),
    Plus(Box<Expr>),
    Opt(Box<Expr>),
    Range(Box<Expr>, usize, Option<usize>),
    Name(String),
}

#[derive(Clone, Debug)]
enum Edge {
    Eps(usize),
    Term(usize, usize),
}

/// A compiled content expression. Node types are schema indices; terms are sets of them.
#[derive(Clone, Debug)]
pub struct ContentExpr {
    states: Vec<Vec<Edge>>,
    terms: Vec<Vec<usize>>,
    accept: usize,
    /// Every node type that may appear somewhere in this content.
    pub allowed: Vec<usize>,
}

/// A set of NFA states (sorted, deduplicated).
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub struct MatchState(Vec<usize>);

impl ContentExpr {
    /// Compiles `src`; `resolve` maps a node or group name to the node types it stands for.
    pub fn compile(
        src: &str,
        resolve: &dyn Fn(&str) -> Option<Vec<usize>>,
    ) -> Result<ContentExpr, String> {
        let tokens = tokenize(src);
        let mut p = Parser { tokens, pos: 0 };
        let expr = p.choice()?;
        if p.pos != p.tokens.len() {
            return Err(format!(
                "unexpected `{}` in content expression `{src}`",
                p.tokens.get(p.pos).map_or("", String::as_str)
            ));
        }
        let mut b = Builder {
            states: vec![Vec::new()],
            terms: Vec::new(),
            resolve,
        };
        let end = b.build(&expr, 0)?;
        let mut allowed: Vec<usize> = b.terms.iter().flatten().copied().collect();
        allowed.sort_unstable();
        allowed.dedup();
        Ok(ContentExpr {
            states: b.states,
            terms: b.terms,
            accept: end,
            allowed,
        })
    }

    pub fn start(&self) -> MatchState {
        self.closure(vec![0])
    }

    /// The states after consuming a node of type `t`, or `None` when `t` is not allowed here.
    pub fn step(&self, st: &MatchState, t: usize) -> Option<MatchState> {
        let mut next = Vec::new();
        for &s in &st.0 {
            for e in self.edges(s) {
                if let Edge::Term(term, to) = e
                    && self.term(*term).contains(&t)
                {
                    next.push(*to);
                }
            }
        }
        if next.is_empty() {
            None
        } else {
            Some(self.closure(next))
        }
    }

    pub fn accepts(&self, st: &MatchState) -> bool {
        st.0.contains(&self.accept)
    }

    /// True when the whole sequence of node types matches.
    pub fn matches(&self, types: &[usize]) -> bool {
        let mut st = self.start();
        for &t in types {
            match self.step(&st, t) {
                Some(n) => st = n,
                None => return false,
            }
        }
        self.accepts(&st)
    }

    /// The shortest sequence of `fillable` node types that completes the match from `st`.
    pub fn fill_end(
        &self,
        st: &MatchState,
        fillable: &dyn Fn(usize) -> bool,
    ) -> Option<Vec<usize>> {
        let mut queue = VecDeque::from([(st.clone(), Vec::new())]);
        let mut seen = HashSet::from([st.clone()]);
        let mut steps = 0;
        while let Some((cur, path)) = queue.pop_front() {
            if self.accepts(&cur) {
                return Some(path);
            }
            steps += 1;
            if steps > MAX_FILL_STEPS {
                return None;
            }
            for t in self.next_types(&cur).into_iter().filter(|t| fillable(*t)) {
                let Some(n) = self.step(&cur, t) else {
                    continue;
                };
                if seen.insert(n.clone()) {
                    let mut p = path.clone();
                    p.push(t);
                    queue.push_back((n, p));
                }
            }
        }
        None
    }

    /// The first type of each term reachable from `st` (the default node for that slot).
    pub fn next_types(&self, st: &MatchState) -> Vec<usize> {
        let mut out = Vec::new();
        for &s in &st.0 {
            for e in self.edges(s) {
                if let Edge::Term(term, _) = e
                    && let Some(&first) = self.term(*term).first()
                    && !out.contains(&first)
                {
                    out.push(first);
                }
            }
        }
        out
    }

    /// Every node type that can be consumed from `st` (all members of each reachable term, in order).
    pub fn allowed_types(&self, st: &MatchState) -> Vec<usize> {
        let mut out = Vec::new();
        for &s in &st.0 {
            for e in self.edges(s) {
                let Edge::Term(term, _) = e else { continue };
                for &t in self.term(*term) {
                    if !out.contains(&t) {
                        out.push(t);
                    }
                }
            }
        }
        out
    }

    /// True when the content can be empty.
    pub fn allows_empty(&self) -> bool {
        self.accepts(&self.start())
    }

    fn edges(&self, s: usize) -> &[Edge] {
        self.states.get(s).map_or(&[], Vec::as_slice)
    }

    fn term(&self, t: usize) -> &[usize] {
        self.terms.get(t).map_or(&[], Vec::as_slice)
    }

    fn closure(&self, seed: Vec<usize>) -> MatchState {
        let mut seen = vec![false; self.states.len()];
        let mut stack = seed;
        let mut out = Vec::new();
        while let Some(s) = stack.pop() {
            let Some(v) = seen.get_mut(s).filter(|v| !**v) else {
                continue;
            };
            *v = true;
            out.push(s);
            for e in self.edges(s) {
                if let Edge::Eps(to) = e {
                    stack.push(*to);
                }
            }
        }
        out.sort_unstable();
        MatchState(out)
    }
}

fn tokenize(src: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut word = String::new();
    for c in src.chars() {
        if c.is_alphanumeric() || c == '_' || c == '-' {
            word.push(c);
            continue;
        }
        if !word.is_empty() {
            out.push(mem::take(&mut word));
        }
        if !c.is_whitespace() {
            out.push(c.to_string());
        }
    }
    if !word.is_empty() {
        out.push(word);
    }
    out
}

struct Parser {
    tokens: Vec<String>,
    pos: usize,
}

impl Parser {
    fn peek(&self) -> Option<&str> {
        self.tokens.get(self.pos).map(String::as_str)
    }

    fn eat(&mut self, tok: &str) -> bool {
        if self.peek() == Some(tok) {
            self.pos += 1;
            return true;
        }
        false
    }

    fn choice(&mut self) -> Result<Expr, String> {
        let mut alts = vec![self.seq()?];
        while self.eat("|") {
            alts.push(self.seq()?);
        }
        Ok(if alts.len() == 1 {
            alts.remove(0)
        } else {
            Expr::Choice(alts)
        })
    }

    fn seq(&mut self) -> Result<Expr, String> {
        let mut items = Vec::new();
        while let Some(t) = self.peek() {
            if t == ")" || t == "|" {
                break;
            }
            items.push(self.subscript()?);
        }
        if items.is_empty() {
            return Err("empty content expression".into());
        }
        Ok(if items.len() == 1 {
            items.remove(0)
        } else {
            Expr::Seq(items)
        })
    }

    fn subscript(&mut self) -> Result<Expr, String> {
        let mut e = self.atom()?;
        loop {
            e = match self.peek() {
                Some("*") => Expr::Star(Box::new(e)),
                Some("+") => Expr::Plus(Box::new(e)),
                Some("?") => Expr::Opt(Box::new(e)),
                Some("{") => self.range(e)?,
                _ => return Ok(e),
            };
            if !matches!(e, Expr::Range(..)) {
                self.pos += 1;
            }
        }
    }

    fn range(&mut self, e: Expr) -> Result<Expr, String> {
        self.pos += 1;
        let min = self.number()?;
        let max = if self.eat(",") {
            if self.peek() == Some("}") {
                None
            } else {
                Some(self.number()?)
            }
        } else {
            Some(min)
        };
        if !self.eat("}") {
            return Err("unterminated `{` in content expression".into());
        }
        Ok(Expr::Range(Box::new(e), min, max))
    }

    fn number(&mut self) -> Result<usize, String> {
        let n = self
            .peek()
            .and_then(|t| t.parse::<usize>().ok())
            .ok_or("expected a number")?;
        self.pos += 1;
        if n > MAX_REPEAT {
            return Err(format!("repeat count {n} exceeds {MAX_REPEAT}"));
        }
        Ok(n)
    }

    fn atom(&mut self) -> Result<Expr, String> {
        if self.eat("(") {
            let e = self.choice()?;
            if !self.eat(")") {
                return Err("missing `)` in content expression".into());
            }
            return Ok(e);
        }
        let t = self
            .peek()
            .ok_or("unexpected end of content expression")?
            .to_string();
        if !t
            .chars()
            .all(|c| c.is_alphanumeric() || c == '_' || c == '-')
        {
            return Err(format!("unexpected `{t}` in content expression"));
        }
        self.pos += 1;
        Ok(Expr::Name(t))
    }
}

struct Builder<'a> {
    states: Vec<Vec<Edge>>,
    terms: Vec<Vec<usize>>,
    resolve: &'a dyn Fn(&str) -> Option<Vec<usize>>,
}

impl Builder<'_> {
    fn node(&mut self) -> usize {
        self.states.push(Vec::new());
        self.states.len() - 1
    }

    fn eps(&mut self, from: usize, to: usize) {
        if let Some(edges) = self.states.get_mut(from) {
            edges.push(Edge::Eps(to));
        }
    }

    /// Builds `e` starting at state `from`; returns the end state.
    fn build(&mut self, e: &Expr, from: usize) -> Result<usize, String> {
        match e {
            Expr::Name(n) => self.name(n, from),
            Expr::Seq(items) => items.iter().try_fold(from, |at, it| self.build(it, at)),
            Expr::Choice(alts) => self.choice(alts, from),
            Expr::Star(inner) => self.star(inner, from),
            Expr::Plus(inner) => {
                let mid = self.build(inner, from)?;
                self.star(inner, mid)
            }
            Expr::Opt(inner) => {
                let end = self.build(inner, from)?;
                self.eps(from, end);
                Ok(end)
            }
            Expr::Range(inner, min, max) => self.range(inner, *min, *max, from),
        }
    }

    fn name(&mut self, n: &str, from: usize) -> Result<usize, String> {
        let types = (self.resolve)(n).ok_or_else(|| format!("unknown node or group `{n}`"))?;
        self.terms.push(types);
        let to = self.node();
        if let Some(edges) = self.states.get_mut(from) {
            edges.push(Edge::Term(self.terms.len() - 1, to));
        }
        Ok(to)
    }

    fn choice(&mut self, alts: &[Expr], from: usize) -> Result<usize, String> {
        let end = self.node();
        for alt in alts {
            let start = self.node();
            self.eps(from, start);
            let e = self.build(alt, start)?;
            self.eps(e, end);
        }
        Ok(end)
    }

    fn star(&mut self, inner: &Expr, from: usize) -> Result<usize, String> {
        let loop_start = self.node();
        self.eps(from, loop_start);
        let end = self.build(inner, loop_start)?;
        self.eps(end, loop_start);
        Ok(loop_start)
    }

    fn range(
        &mut self,
        inner: &Expr,
        min: usize,
        max: Option<usize>,
        from: usize,
    ) -> Result<usize, String> {
        let mut at = from;
        for _ in 0..min {
            at = self.build(inner, at)?;
        }
        let Some(max) = max else {
            return self.star(inner, at);
        };
        let end = self.node();
        self.eps(at, end);
        for _ in min..max {
            at = self.build(inner, at)?;
            self.eps(at, end);
        }
        Ok(end)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn resolve(n: &str) -> Option<Vec<usize>> {
        match n {
            "paragraph" => Some(vec![0]),
            "heading" => Some(vec![1]),
            "block" => Some(vec![0, 1, 2]),
            "column" => Some(vec![3]),
            "tableCell" => Some(vec![4]),
            "tableHeader" => Some(vec![5]),
            _ => None,
        }
    }

    #[test]
    fn expressions_match_like_prosemirror() {
        let c = |s: &str| ContentExpr::compile(s, &resolve).unwrap_or_else(|e| panic!("{e}"));
        assert!(c("block+").matches(&[0, 1, 2]));
        assert!(!c("block+").matches(&[]));
        assert!(c("paragraph block*").matches(&[0]));
        assert!(!c("paragraph block*").matches(&[1, 0]));
        assert!(c("column{2,3}").matches(&[3, 3]));
        assert!(c("column{2,3}").matches(&[3, 3, 3]));
        assert!(!c("column{2,3}").matches(&[3]));
        assert!(!c("column{2,3}").matches(&[3, 3, 3, 3]));
        assert!(c("(tableCell | tableHeader)*").matches(&[4, 5, 4]));
        assert!(c("(tableCell | tableHeader)*").allows_empty());
        assert!(ContentExpr::compile("nope+", &resolve).is_err());
        assert!(ContentExpr::compile("column{2,999}", &resolve).is_err());
    }

    #[test]
    fn fill_finds_the_shortest_completion() {
        let e =
            ContentExpr::compile("paragraph block*", &resolve).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(e.fill_end(&e.start(), &|_| true), Some(vec![0]));
        let cols = ContentExpr::compile("column{2,3}", &resolve).unwrap_or_else(|e| panic!("{e}"));
        assert_eq!(cols.fill_end(&cols.start(), &|_| true), Some(vec![3, 3]));
    }
}
