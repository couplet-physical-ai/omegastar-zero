// Prints what Rust's std::net makes of each input line: `IpAddr|Ipv4Addr|Ipv6Addr|SocketAddr` by `Display`,
// `-` where parsing fails. See corpus.ts for how it is run.
use std::io::{BufRead, Write};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::str::FromStr;

fn show<T: FromStr + std::fmt::Display>(text: &str) -> String {
    T::from_str(text).map_or_else(|_| "-".to_owned(), |v| v.to_string())
}

fn main() {
    let stdin = std::io::stdin();
    let mut out = std::io::BufWriter::new(std::io::stdout());
    for line in stdin.lock().lines() {
        let line = line.expect("read a line");
        let row = [show::<IpAddr>(&line), show::<Ipv4Addr>(&line), show::<Ipv6Addr>(&line), show::<SocketAddr>(&line)];
        writeln!(out, "{}", row.join("|")).expect("write a line");
    }
}
