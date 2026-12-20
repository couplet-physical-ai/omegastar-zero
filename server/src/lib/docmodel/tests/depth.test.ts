// Entry points avoid recursion with input depth.
// Tests cover 10,000-deep Yjs pages, JSON, Markdown and HTML on Rust's 1 MiB stack.
// Recursive traversal would overflow it. Cases cover read, cut, keep and refusal outcomes.
// Shared helpers live in `depth/mod.ts`.
import { describe } from "bun:test";
import { tests as bounds } from "./depth/bounds.ts";
import { tests as formats } from "./depth/formats.ts";
import { tests as free } from "./depth/free.ts";
import { tests as yjs } from "./depth/yjs.ts";

describe("bounds", bounds);
describe("formats", formats);
describe("free", free);
describe("yjs", yjs);
