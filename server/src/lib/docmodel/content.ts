// `ProseMirror` content expressions (`block+`, `paragraph block*`, `column{2,3}`, `(a | b)*`) compiled to an NFA.
import { isAlphanumeric, isWhitespace } from "./rs.ts";

const MAX_REPEAT = 64;
const MAX_FILL_STEPS = 256;

type Expr =
  | { kind: "Choice"; alts: Expr[] }
  | { kind: "Seq"; items: Expr[] }
  | { kind: "Star"; inner: Expr }
  | { kind: "Plus"; inner: Expr }
  | { kind: "Opt"; inner: Expr }
  | { kind: "Range"; inner: Expr; min: number; max: number | undefined }
  | { kind: "Name"; name: string };

type Edge = { kind: "Eps"; to: number } | { kind: "Term"; term: number; to: number };

const NO_EDGES: readonly Edge[] = [];
const NO_TYPES: readonly number[] = [];

/** A set of NFA states (sorted, deduplicated). Rust tuple struct: field `0` is `states`. */
export class MatchState {
  constructor(readonly states: number[]) {}

  /** `MatchState == MatchState`. */
  eq(other: MatchState): boolean {
    return this.key() === other.key();
  }

  /** A string key for hash sets and maps (`Hash`). */
  key(): string {
    return this.states.join(",");
  }

  clone(): MatchState {
    return new MatchState([...this.states]);
  }
}

/** A compiled content expression. Node types are schema indices; terms are sets of them. */
export class ContentExpr {
  private readonly states: Edge[][];
  private readonly terms: number[][];
  private readonly accept: number;
  /** Every node type that may appear somewhere in this content. */
  allowed: number[];

  private constructor(states: Edge[][], terms: number[][], accept: number, allowed: number[]) {
    this.states = states;
    this.terms = terms;
    this.accept = accept;
    this.allowed = allowed;
  }

  /**
   * Compiles `src`; `resolve` maps node and group names to node types. Throws an `Error` containing the validation
   * message.
   */
  static compile(src: string, resolve: (name: string) => number[] | undefined): ContentExpr {
    const tokens = tokenize(src);
    const p = new Parser(tokens);
    const expr = p.choice();
    if (p.pos !== p.tokens.length) {
      throw new Error(`unexpected \`${p.tokens[p.pos] ?? ""}\` in content expression \`${src}\``);
    }
    const b = new Builder(resolve);
    const end = b.build(expr, 0);
    const allowed = [...new Set(b.terms.flat())].toSorted((x, y) => x - y);
    return new ContentExpr(b.states, b.terms, end, allowed);
  }

  start(): MatchState {
    return this.closure([0]);
  }

  /** The states after consuming a node of type `t`, or `undefined` when `t` is not allowed here. */
  step(st: MatchState, t: number): MatchState | undefined {
    const next: number[] = [];
    for (const s of st.states) {
      for (const e of this.edges(s)) {
        if (e.kind === "Term" && this.term(e.term).includes(t)) next.push(e.to);
      }
    }
    return next.length === 0 ? undefined : this.closure(next);
  }

  accepts(st: MatchState): boolean {
    return st.states.includes(this.accept);
  }

  /** True when the whole sequence of node types matches. */
  matches(types: readonly number[]): boolean {
    let st = this.start();
    for (const t of types) {
      const n = this.step(st, t);
      if (n === undefined) return false;
      st = n;
    }
    return this.accepts(st);
  }

  /** The shortest sequence of `fillable` node types that completes the match from `st`. */
  fillEnd(st: MatchState, fillable: (t: number) => boolean): number[] | undefined {
    const queue: [MatchState, number[]][] = [[st.clone(), []]];
    let head = 0;
    const seen = new Set<string>([st.key()]);
    let steps = 0;
    while (head < queue.length) {
      const [cur, path] = queue[head] as [MatchState, number[]];
      head++;
      if (this.accepts(cur)) return path;
      steps++;
      if (steps > MAX_FILL_STEPS) return undefined;
      for (const t of this.nextTypes(cur).filter((x) => fillable(x))) {
        const n = this.step(cur, t);
        if (n === undefined) continue;
        const k = n.key();
        if (!seen.has(k)) {
          seen.add(k);
          queue.push([n, [...path, t]]);
        }
      }
    }
    return undefined;
  }

  /** The first type of each term reachable from `st` (the default node for that slot). */
  nextTypes(st: MatchState): number[] {
    const out: number[] = [];
    for (const s of st.states) {
      for (const e of this.edges(s)) {
        if (e.kind !== "Term") continue;
        const first = this.term(e.term)[0];
        if (first !== undefined && !out.includes(first)) out.push(first);
      }
    }
    return out;
  }

  /** Every node type that can be consumed from `st` (all members of each reachable term, in order). */
  allowedTypes(st: MatchState): number[] {
    const out: number[] = [];
    for (const s of st.states) {
      for (const e of this.edges(s)) {
        if (e.kind !== "Term") continue;
        for (const t of this.term(e.term)) {
          if (!out.includes(t)) out.push(t);
        }
      }
    }
    return out;
  }

  /** True when the content can be empty. */
  allowsEmpty(): boolean {
    return this.accepts(this.start());
  }

  private edges(s: number): readonly Edge[] {
    return this.states[s] ?? NO_EDGES;
  }

  private term(t: number): readonly number[] {
    return this.terms[t] ?? NO_TYPES;
  }

  private closure(from: number[]): MatchState {
    const seen = Array.from({ length: this.states.length }, () => false);
    const stack = from;
    const out: number[] = [];
    while (stack.length > 0) {
      const s = stack.pop() as number;
      if (s >= seen.length || seen[s] === true) continue;
      seen[s] = true;
      out.push(s);
      for (const e of this.edges(s)) {
        if (e.kind === "Eps") stack.push(e.to);
      }
    }
    out.sort((a, b) => a - b);
    return new MatchState(out);
  }
}

function isWordChar(c: string): boolean {
  return isAlphanumeric(c) || c === "_" || c === "-";
}

function tokenize(src: string): string[] {
  const out: string[] = [];
  let word = "";
  for (const c of src) {
    if (isWordChar(c)) {
      word += c;
      continue;
    }
    if (word !== "") {
      out.push(word);
      word = "";
    }
    if (!isWhitespace(c)) out.push(c);
  }
  if (word !== "") out.push(word);
  return out;
}

const USIZE_MAX = (1n << 64n) - 1n;

class Parser {
  pos = 0;
  constructor(readonly tokens: string[]) {}

  peek(): string | undefined {
    return this.tokens[this.pos];
  }

  eat(tok: string): boolean {
    if (this.peek() === tok) {
      this.pos++;
      return true;
    }
    return false;
  }

  choice(): Expr {
    const alts = [this.seq()];
    while (this.eat("|")) alts.push(this.seq());
    return alts.length === 1 ? (alts[0] as Expr) : { kind: "Choice", alts };
  }

  seq(): Expr {
    const items: Expr[] = [];
    for (let t = this.peek(); t !== undefined; t = this.peek()) {
      if (t === ")" || t === "|") break;
      items.push(this.subscript());
    }
    if (items.length === 0) throw new Error("empty content expression");
    return items.length === 1 ? (items[0] as Expr) : { kind: "Seq", items };
  }

  subscript(): Expr {
    let e = this.atom();
    for (;;) {
      const t = this.peek();
      if (t === "*") e = { kind: "Star", inner: e };
      else if (t === "+") e = { kind: "Plus", inner: e };
      else if (t === "?") e = { kind: "Opt", inner: e };
      else if (t === "{") e = this.range(e);
      else return e;
      if (e.kind !== "Range") this.pos++;
    }
  }

  range(e: Expr): Expr {
    this.pos++;
    const min = this.number();
    let max: number | undefined;
    if (this.eat(",")) {
      max = this.peek() === "}" ? undefined : this.number();
    } else {
      max = min;
    }
    if (!this.eat("}")) throw new Error("unterminated `{` in content expression");
    return { kind: "Range", inner: e, min, max };
  }

  /** `t.parse::<usize>()`: ASCII digits after an optional `+`, at most `usize::MAX`. */
  number(): number {
    const t = this.peek();
    if (t === undefined || !/^\+?[0-9]+$/.test(t)) throw new Error("expected a number");
    const n = BigInt(t);
    if (n > USIZE_MAX) throw new Error("expected a number");
    this.pos++;
    if (n > BigInt(MAX_REPEAT)) throw new Error(`repeat count ${n} exceeds ${MAX_REPEAT}`);
    return Number(n);
  }

  atom(): Expr {
    if (this.eat("(")) {
      const e = this.choice();
      if (!this.eat(")")) throw new Error("missing `)` in content expression");
      return e;
    }
    const t = this.peek();
    if (t === undefined) throw new Error("unexpected end of content expression");
    if (!Array.from(t).every(isWordChar)) throw new Error(`unexpected \`${t}\` in content expression`);
    this.pos++;
    return { kind: "Name", name: t };
  }
}

class Builder {
  states: Edge[][] = [[]];
  terms: number[][] = [];
  constructor(readonly resolve: (name: string) => number[] | undefined) {}

  node(): number {
    this.states.push([]);
    return this.states.length - 1;
  }

  eps(from: number, to: number): void {
    this.states[from]?.push({ kind: "Eps", to });
  }

  /** Builds `e` starting at state `from`; returns the end state. */
  build(e: Expr, from: number): number {
    switch (e.kind) {
      case "Name":
        return this.name(e.name, from);
      case "Seq":
        return e.items.reduce((at, it) => this.build(it, at), from);
      case "Choice":
        return this.choice(e.alts, from);
      case "Star":
        return this.star(e.inner, from);
      case "Plus": {
        const mid = this.build(e.inner, from);
        return this.star(e.inner, mid);
      }
      case "Opt": {
        const end = this.build(e.inner, from);
        this.eps(from, end);
        return end;
      }
      case "Range":
        return this.range(e.inner, e.min, e.max, from);
    }
  }

  name(n: string, from: number): number {
    const types = this.resolve(n);
    if (types === undefined) throw new Error(`unknown node or group \`${n}\``);
    this.terms.push(types);
    const to = this.node();
    this.states[from]?.push({ kind: "Term", term: this.terms.length - 1, to });
    return to;
  }

  choice(alts: readonly Expr[], from: number): number {
    const end = this.node();
    for (const alt of alts) {
      const start = this.node();
      this.eps(from, start);
      const e = this.build(alt, start);
      this.eps(e, end);
    }
    return end;
  }

  star(inner: Expr, from: number): number {
    const loopStart = this.node();
    this.eps(from, loopStart);
    const end = this.build(inner, loopStart);
    this.eps(end, loopStart);
    return loopStart;
  }

  range(inner: Expr, min: number, max: number | undefined, from: number): number {
    let at = from;
    for (let i = 0; i < min; i++) at = this.build(inner, at);
    if (max === undefined) return this.star(inner, at);
    const end = this.node();
    this.eps(at, end);
    for (let i = min; i < max; i++) {
      at = this.build(inner, at);
      this.eps(at, end);
    }
    return end;
  }
}
