//! Re-encode frames using the pinned Rust implementation.
use mdbn_wire::{Cbor, cbor};
use std::io::{self, BufRead};

fn shape(value: &Cbor, out: &mut String) {
    match value {
        Cbor::Uint(_) => out.push('u'),
        Cbor::Nint(_) => out.push('i'),
        Cbor::Bytes(_) => out.push('b'),
        Cbor::Text(_) => out.push('s'),
        Cbor::Float(_) => out.push('f'),
        Cbor::Bool(_) => out.push('?'),
        Cbor::Null => out.push('n'),
        Cbor::Array(values) => {
            out.push('[');
            for v in values { shape(v, out); }
            out.push('.');
        }
        Cbor::Map(entries) => {
            out.push('{');
            for (k, v) in entries { shape(k, out); shape(v, out); }
            out.push('.');
        }
    }
}
fn main() {
    use std::fmt::Write;
    for raw in io::stdin().lock().lines() {
        let raw = raw.unwrap();
        let text = raw.strip_prefix('x').unwrap();
        let data: Vec<u8> = (0..text.len()).step_by(2)
            .map(|i| u8::from_str_radix(&text[i..i+2], 16).unwrap()).collect();
        match cbor::decode(&data) {
            Ok(value) => {
                let mut line = String::new();
                shape(&value, &mut line);
                line.push(':');
                for b in cbor::encode(&value).unwrap() { write!(line, "{b:02x}").unwrap(); }
                println!("{line}");
            }
            Err(e) => println!("!{e:?}"),
        }
    }
}
