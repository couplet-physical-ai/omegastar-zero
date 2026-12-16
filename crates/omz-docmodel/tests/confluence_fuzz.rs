//! Hostile input for `from_confluence_storage`: random storage fragments, fixture mutations, pathological
//! nesting and size. Never a panic, always a valid doc, never a placeholder the converter did not issue.
#![expect(
    clippy::as_conversions,
    reason = "test arithmetic on small generated sizes"
)]
#[cfg(test)]
#[path = "confluence_parts/util.rs"]
mod util;

use omz_docmodel::{
    ConfluenceCtx, Imported, Resolution, from_confluence_storage, has_placeholders, resolve_refs,
    validate,
};
use proptest::prelude::*;
use std::fmt::Write as _;
use std::time::{Duration, Instant};

#[cfg(test)]
fn ctx() -> ConfluenceCtx {
    util::ctx()
}

/// The invariants every conversion keeps, whatever the input.
#[cfg(test)]
fn check(input: &str) -> Imported {
    let imp = from_confluence_storage(input, &ctx());
    let again = validate(imp.doc.to_json());
    assert!(
        again.is_ok(),
        "invalid doc: {:?} for {input:?}",
        again.err()
    );
    assert_eq!(
        has_placeholders(&imp.doc),
        !imp.refs.is_empty(),
        "foreign placeholder for {input:?}"
    );
    let resolved = resolve_refs(&imp.doc, &imp.refs, |_| {
        Resolution::ReplaceWithParagraph("gone".into())
    })
    .unwrap_or_else(|e| panic!("{e}"));
    assert!(
        !has_placeholders(&resolved) && validate(resolved.to_json()).is_ok(),
        "resolution for {input:?}"
    );
    imp
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::collection;
    use proptest::sample;

    const FRAGS: &[&str] = &[
        "<p>",
        "</p>",
        "<h2>",
        "</h2>",
        "<ul>",
        "<li>",
        "</li>",
        "</ul>",
        "<ol start=\"-5\" type=\"z\">",
        "</ol>",
        "<table data-layout=\"x\">",
        "<tr>",
        "<td colspan=\"9999999\" rowspan=\"0\">",
        "<th data-highlight-colour=\"#zz\">",
        "</td>",
        "</th>",
        "</tr>",
        "</table>",
        "<tbody>",
        "<colgroup><col style=\"width: 1e309px\"/><col width=\"-3\"/></colgroup>",
        "<ac:structured-macro ac:name=\"expand\">",
        "<ac:structured-macro ac:name=\"code\">",
        "<ac:structured-macro ac:name=\"info\">",
        "<ac:structured-macro ac:name=\"section\">",
        "<ac:structured-macro ac:name=\"column\">",
        "<ac:structured-macro ac:name=\"status\">",
        "<ac:structured-macro ac:name=\"jira\">",
        "<ac:structured-macro ac:name=\"zzz\">",
        "<ac:structured-macro ac:name=\"excerpt\">",
        "<ac:structured-macro ac:name=\"anchor\">",
        "<ac:structured-macro ac:name=\"include\">",
        "<ac:structured-macro ac:name=\"drawio\">",
        "<ac:structured-macro ac:name=\"widget\">",
        "<ac:structured-macro ac:name=\"roadmap\">",
        "<ac:structured-macro ac:name=\"children\">",
        "</ac:structured-macro>",
        "<ac:parameter ac:name=\"title\">",
        "<ac:parameter ac:name=\"\">",
        "<ac:parameter ac:name=\"key\">",
        "<ac:parameter ac:name=\"url\"><ri:url ri:value=\"javascript:alert(1)\"/>",
        "<ac:parameter ac:name=\"source\">%7B%22lanes%22%3A1",
        "</ac:parameter>",
        "<ac:rich-text-body>",
        "</ac:rich-text-body>",
        "<ac:plain-text-body><![CDATA[x < y]]></ac:plain-text-body>",
        "<ac:layout><ac:layout-section ac:type=\"two_equal\" ac:breakout-mode=\"wide\"><ac:layout-cell>",
        "</ac:layout-cell><ac:layout-cell>",
        "</ac:layout-cell></ac:layout-section></ac:layout>",
        "<ac:task-list><ac:task><ac:task-status>complete</ac:task-status><ac:task-body>",
        "</ac:task-body></ac:task></ac:task-list>",
        "<ac:link><ri:page ri:content-title=\"T\"/></ac:link>",
        "<ac:link><ri:user ri:account-id=\"a\"/></ac:link>",
        "<ac:link ac:anchor=\"x\">",
        "</ac:link>",
        "<ac:link-body>",
        "</ac:link-body>",
        "<ac:link><ri:attachment ri:filename=\"f.pdf\"><ri:page ri:content-title=\"P\"/></ri:attachment></ac:link>",
        "<ac:image ac:width=\"99999\"><ri:attachment ri:filename=\"a.png\"/></ac:image>",
        "<ac:image><ri:url ri:value=\"javascript:alert(1)\"/></ac:image>",
        "<a href=\"javascript:alert(1)\">",
        "<a href=\"https://unresolved.invalid/cfref/0\">",
        "<a href=\"#h\">",
        "<a href=\"/wiki/x/1\">",
        "</a>",
        "<img src=\"data:text/html,x\" onerror=\"alert(1)\">",
        "<img src=\"https://unresolved.invalid/x.png\">",
        "<ac:emoticon ac:name=\"tick\"/>",
        "<ac:emoticon ac:emoji-id=\"110000-d800\"/>",
        "<time datetime=\"2026-13-45\"/>",
        "<time datetime=\"2026-02-03\"/>",
        "<br>",
        "<hr/>",
        "&nbsp;",
        "&zz;",
        "&#0;",
        "&#x110000;",
        "&",
        "<",
        ">",
        "\"",
        "<!--",
        "-->",
        "<![CDATA[",
        "]]>",
        "<strong>",
        "</strong>",
        "<code>",
        "</code>",
        "<sub><sup>",
        "</sup></sub>",
        "<span style=\"color: var(--x, rgb(300,-1,9e9)); background: #12\">",
        "</span>",
        "<ac:adf-extension><ac:adf-node type=\"panel\"><ac:adf-content>",
        "<ac:adf-node type=\"decision-list\"><ac:adf-node type=\"decision-item\"><ac:adf-content>",
        "</ac:adf-content></ac:adf-node></ac:adf-extension>",
        "<script>alert(1)</script>",
        "<pre>",
        "</pre>",
        "<blockquote>",
        "</blockquote>",
        "<ac:placeholder>",
        "</ac:placeholder>",
        "<iframe src=\"https://www.youtube.com/embed/x\"></iframe>",
        "\u{202e}",
        "\u{feff}",
        "\0",
    ];

    fn fragment() -> impl Strategy<Value = String> {
        prop_oneof![
            3 => sample::select(FRAGS).prop_map(String::from),
            1 => "[a-zA-Z0-9 é\u{1F680}\u{202E}=;:#/-]{0,12}",
        ]
    }

    proptest! {
        #![proptest_config(ProptestConfig { cases: 256, .. ProptestConfig::default() })]
        #[test]
        fn random_storage_never_breaks(parts in collection::vec(fragment(), 0..60)) {
            check(&parts.concat());
        }
    }

    /// xorshift64*: a fixed, dependency-free sequence so the mutation run is the same every time.
    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> usize {
            self.0 ^= self.0 >> 12;
            self.0 ^= self.0 << 25;
            self.0 ^= self.0 >> 27;
            (self.0.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 33) as usize
        }

        fn below(&mut self, n: usize) -> usize {
            if n == 0 { 0 } else { self.next() % n }
        }
    }

    fn mutate(chars: &mut Vec<char>, rng: &mut Rng) {
        let len = chars.len();
        let at = rng.below(len + 1);
        let span = rng.below(40).min(len - at.min(len));
        match rng.below(5) {
            0 => {
                chars.drain(at..at + span);
            }
            1 => {
                let frag = FRAGS[rng.below(FRAGS.len())];
                chars.splice(at..at, frag.chars());
            }
            2 => {
                let copy: Vec<char> = chars[at..at + span].to_vec();
                chars.splice(at..at, copy);
            }
            3 => chars.truncate(at),
            _ => {
                if let Some(c) = chars.get_mut(at) {
                    *c = ['<', '>', '&', '"', '/', ']', '\0'][rng.below(7)];
                }
            }
        }
    }

    #[test]
    fn fixture_mutations_never_break() {
        let fixtures = util::fixtures();
        let mut rng = Rng(0x9e37_79b9_7f4a_7c15);
        let mut runs = 0;
        while runs < 2000 {
            for (_, body) in &fixtures {
                let mut chars: Vec<char> = body.chars().collect();
                for _ in 0..=rng.below(4) {
                    mutate(&mut chars, &mut rng);
                }
                check(&chars.into_iter().collect::<String>());
                runs += 1;
            }
        }
    }

    fn timed(what: &str, limit: Duration, f: impl FnOnce() -> Imported) -> Imported {
        let start = Instant::now();
        let imp = f();
        assert!(start.elapsed() < limit, "{what} took {:?}", start.elapsed());
        imp
    }

    #[test]
    fn hundred_thousand_nested_expands_flatten() {
        let open = "<ac:structured-macro ac:name=\"expand\"><ac:rich-text-body>";
        let close = "</ac:rich-text-body></ac:structured-macro>";
        let input = format!(
            "{}<p>deepest Zorblax</p>{}",
            open.repeat(100_000),
            close.repeat(100_000)
        );
        let imp = timed("nested expands", Duration::from_secs(60), || check(&input));
        assert!(
            omz_docmodel::to_text(&imp.doc).contains("deepest Zorblax"),
            "the deepest text survives"
        );
        assert!(imp.notes.iter().any(|n| n.name == "depth"));
    }

    #[test]
    fn deep_inline_and_list_nesting() {
        for input in [
            format!(
                "<p>{}x{}</p>",
                "<span><strong>".repeat(50_000),
                "</strong></span>".repeat(50_000)
            ),
            format!("{}y", "<ul><li>".repeat(20_000)),
            format!("{}z", "<table><tr><td>".repeat(5_000)),
            format!(
                "{}w",
                "<ac:layout><ac:layout-section ac:type=\"two_equal\"><ac:layout-cell>"
                    .repeat(5_000)
            ),
            "<b>".repeat(200_000),
        ] {
            let imp = timed("deep nesting", Duration::from_secs(30), || check(&input));
            assert!(imp.doc.blocks().len() <= 3);
        }
    }

    #[test]
    fn five_thousand_row_table_is_fast() {
        let rows = (0..5_000).fold(String::new(), |mut out, i| {
            write!(out, "<tr><td><p>row {i}</p></td><td>v{i}</td></tr>").unwrap_or_default();
            out
        });
        let input = format!(
            "<table><colgroup><col style=\"width: 100px\"/><col/></colgroup><tbody>{rows}</tbody></table>"
        );
        let imp = timed("5 000 rows", Duration::from_secs(20), || check(&input));
        let table = &imp.doc.blocks()[0];
        assert_eq!((table.kind.as_str(), table.content.len()), ("table", 5_000));
        assert_eq!(table.content[4_999].content[1].plain_text(), "v4999");
    }

    #[test]
    fn big_text_and_many_elements() {
        let words = "Zorblax sprocket spin test ".repeat(10_000);
        let imp = timed("270 KB paragraph", Duration::from_secs(20), || {
            check(&format!("<p>{words}</p>"))
        });
        assert_eq!(imp.doc.blocks().len(), 1);
        let many = "<p>a<br/>b</p>".repeat(60_000);
        let imp = timed("60 000 paragraphs", Duration::from_secs(60), || {
            check(&many)
        });
        assert!(
            imp.notes.iter().any(|n| n.name == "output.size"),
            "node budget enforced"
        );
    }

    #[test]
    fn injected_urls_never_survive() {
        let input = r#"<p><a href="javascript:alert(1)">x</a><a href=" JAVASCRIPT:alert(1)">y</a>
        <a href="https://unresolved.invalid/cfref/0">z</a></p><img src="javascript:alert(1)"/>
        <ac:image><ri:url ri:value="data:image/png;base64,AAAA"/></ac:image>
        <ac:structured-macro ac:name="widget"><ac:parameter ac:name="url"><ri:url ri:value="javascript:x"/></ac:parameter></ac:structured-macro>
        <ac:structured-macro ac:name="html"><ac:plain-text-body><![CDATA[<script>alert(1)</script>]]></ac:plain-text-body></ac:structured-macro>"#;
        let imp = check(input);
        let json = imp.doc.to_json().to_string().to_ascii_lowercase();
        assert!(
            !json.contains("javascript:\"")
                && !json.contains("\"href\":\"javascript")
                && !json.contains("data:image")
        );
        assert!(imp.refs.is_empty() && !has_placeholders(&imp.doc));
        assert!(
            json.contains("<script>alert(1)</script>"),
            "html macro source kept only as code text"
        );
    }
}
