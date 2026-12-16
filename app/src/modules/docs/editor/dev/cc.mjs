// Cyclomatic complexity of every function in the editor and schema sources, from a real TSX parse (rolldown's oxc
// parser; lizard misreads TSX and merges a component with what follows it). Counted as lizard does: 1 + each if,
// loop, case, catch, ?:, &&, ||, ??. Usage: node src/modules/docs/editor/dev/cc.mjs [--max 10] [--all]
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseAst } from "rolldown/parseAst";

const here = dirname(fileURLToPath(import.meta.url));
const ROOTS = [join(here, ".."), join(here, "../../schema")];
const at = process.argv.indexOf("--max");
const max = at > 0 ? Number(process.argv[at + 1]) : 10;
const all = process.argv.includes("--all");
const SKIP = /(\.test\.|[\\/]dev[\\/]|[\\/]testing[\\/]|\.d\.ts$)/;

function files(dir) {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    if (statSync(p).isDirectory()) return files(p);
    return /\.(ts|tsx)$/.test(p) && !SKIP.test(p) ? [p] : [];
  });
}

const BRANCH = new Set(["IfStatement", "ForStatement", "ForInStatement", "ForOfStatement", "WhileStatement", "DoWhileStatement", "CatchClause", "ConditionalExpression"]);
const FN = new Set(["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression"]);
const kids = (x) => Object.values(x).flatMap((v) => (Array.isArray(v) ? v : [v])).filter((v) => v && typeof v === "object" && typeof v.type === "string");

function branches(x) {
  if (BRANCH.has(x.type)) return 1;
  if (x.type === "SwitchCase" && x.test) return 1;
  return x.type === "LogicalExpression" ? 1 : 0;
}

/** CC of one function body; nested functions are counted on their own. */
function cc(fn) {
  let n = 1;
  const walk = (x) => {
    if (x !== fn && FN.has(x.type)) return;
    n += branches(x);
    kids(x).forEach(walk);
  };
  walk(fn);
  return n;
}

function nameOf(fn, parent) {
  if (fn.id?.name) return fn.id.name;
  if (parent?.type === "VariableDeclarator") return parent.id.name ?? "(destructured)";
  if (parent?.type === "MethodDefinition" || parent?.type === "Property") return parent.key?.name ?? "(computed)";
  if (parent?.type === "CallExpression") return "(callback)";
  if (parent?.type === "JSXExpressionContainer") return "(jsx handler)";
  return "(anonymous)";
}

const lineOf = (src, pos) => src.slice(0, pos).split("\n").length;
const over = [];
for (const file of ROOTS.flatMap(files)) {
  const src = readFileSync(file, "utf8");
  const ast = parseAst(src, { lang: file.endsWith("x") ? "tsx" : "ts" }, file);
  const visit = (x, parent) => {
    if (FN.has(x.type)) {
      const c = cc(x);
      if (c > max || all) over.push({ c, at: `${relative(join(here, "../.."), file)}:${lineOf(src, x.start)}`, name: nameOf(x, parent) });
    }
    kids(x).forEach((k) => visit(k, x));
  };
  visit(ast, null);
}
over.sort((a, b) => b.c - a.c);
for (const o of over) console.log(`${String(o.c).padStart(3)}  ${o.at}  ${o.name}`);
const bad = over.filter((o) => o.c > max);
console.log(bad.length ? `cc: ${bad.length} function(s) over ${max}` : `cc ok: every function ≤ ${max}`);
process.exit(bad.length ? 1 : 0);
