//! Streaming JSONL access that only decodes the fields a scanner asks for.
//!
//! Transcripts reach hundreds of megabytes, nearly all of it message content and tool output.
//! `Raw` captures a field as an undecoded slice, so skipping content costs a scan over its bytes
//! instead of an allocation.

use std::borrow::Cow;
use std::io::{self, Read};

use serde::{Deserialize, Deserializer};
use serde_json::Value;
use serde_json::value::RawValue;

const CHUNK: usize = 1 << 20;

/// Calls `f(line_index, byte_offset, line)` for every physical line, including a final one
/// without a newline. Indices match JavaScript's `content.split('\n')`.
pub fn for_each_line(mut r: impl Read, mut f: impl FnMut(usize, u64, &[u8])) -> io::Result<()> {
    let mut buf = vec![0u8; CHUNK];
    let (mut len, mut searched, mut base, mut index) = (0usize, 0usize, 0u64, 0usize);
    loop {
        if len == buf.len() {
            buf.resize(buf.len() * 2, 0);
        }
        let n = match r.read(&mut buf[len..]) {
            Ok(n) => n,
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        };
        if n == 0 {
            if len > 0 {
                f(index, base, &buf[..len]);
            }
            return Ok(());
        }
        len += n;
        let mut start = 0;
        for nl in memchr::memchr_iter(b'\n', &buf[searched..len]) {
            let end = searched + nl;
            f(index, base + start as u64, &buf[start..end]);
            index += 1;
            start = end + 1;
        }
        buf.copy_within(start..len, 0);
        len -= start;
        base += start as u64;
        searched = len;
    }
}

/// An undecoded JSON value; `None` only when the key is absent (JSON `null` is `Some("null")`).
#[derive(Debug, Clone, Copy, Default)]
pub struct Raw<'a>(pub Option<&'a str>);

impl<'de: 'a, 'a> Deserialize<'de> for Raw<'a> {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        <&'a RawValue>::deserialize(d).map(|r| Raw(Some(r.get())))
    }
}

impl<'a> Raw<'a> {
    pub fn is_true(self) -> bool {
        self.0 == Some("true")
    }

    pub fn present(self) -> bool {
        self.0.is_some()
    }

    /// The decoded value when it is a JSON string.
    pub fn str(self) -> Option<Cow<'a, str>> {
        let raw = self.0?;
        let inner = raw.strip_prefix('"')?.strip_suffix('"')?;
        if !inner.contains('\\') {
            return Some(Cow::Borrowed(inner));
        }
        serde_json::from_str(raw).or_else(|_| serde_json::from_str(&replace_lone_surrogates(raw))).ok().map(Cow::Owned)
    }

    /// Trimmed, non-empty string.
    pub fn text(self) -> Option<String> {
        self.str().map(|s| s.trim().to_owned()).filter(|s| !s.is_empty())
    }

    pub fn num(self) -> Option<f64> {
        serde_json::from_str::<f64>(self.0?).ok().filter(|n| n.is_finite())
    }
}

/// Parses one JSONL object into `$ty`, falling back to a tolerant re-encode for lines strict
/// parsing refuses but `JSON.parse` accepts. `$owned` keeps the re-encoded text alive.
macro_rules! parse_line {
    ($ty:ty, $line:expr, $owned:ident) => {{
        let line: &[u8] = $line.trim_ascii();
        if line.first() != Some(&b'{') {
            None
        } else {
            match serde_json::from_slice::<$ty>(line) {
                Ok(v) => Some(v),
                Err(_) => {
                    $owned = $crate::jsonl::repair(line);
                    $owned.as_deref().and_then(|s| serde_json::from_str::<$ty>(s).ok())
                }
            }
        }
    }};
}
pub(crate) use parse_line;

pub fn repair(line: &[u8]) -> Option<String> {
    let text = replace_lone_surrogates(&String::from_utf8_lossy(line));
    let value: Value = serde_json::from_str(&text).ok()?;
    value.is_object().then(|| value.to_string())
}

/// Rewrites unpaired `\uD800`–`\uDFFF` escapes, which JavaScript allows, to `\uFFFD`.
fn replace_lone_surrogates(s: &str) -> String {
    let b = s.as_bytes();
    let unit = |i: usize| -> Option<u32> {
        (b.get(i) == Some(&b'\\') && b.get(i + 1) == Some(&b'u'))
            .then(|| b.get(i + 2..i + 6))
            .flatten()
            .and_then(|h| std::str::from_utf8(h).ok())
            .and_then(|h| u32::from_str_radix(h, 16).ok())
    };
    let mut out = String::with_capacity(s.len());
    let (mut i, mut copied) = (0, 0);
    while i < b.len() {
        if b[i] != b'\\' {
            i += 1;
            continue;
        }
        match unit(i) {
            Some(0xD800..=0xDBFF) if matches!(unit(i + 6), Some(0xDC00..=0xDFFF)) => i += 12,
            Some(0xD800..=0xDFFF) => {
                out.push_str(&s[copied..i]);
                out.push_str("\\uFFFD");
                i += 6;
                copied = i;
            }
            _ => i += 2,
        }
    }
    out.push_str(&s[copied.min(s.len())..]);
    out
}

/// `Math.round` for token counts: non-numeric, non-finite and negative values become 0.
pub fn count(v: Option<&Value>) -> u64 {
    v.and_then(Value::as_f64).filter(|n| n.is_finite() && *n > 0.0).map_or(0, |n| (n + 0.5).floor() as u64)
}

pub fn text(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

pub fn number(v: Option<&Value>) -> Option<f64> {
    v.and_then(Value::as_f64).filter(|n| n.is_finite())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Returns one byte per read so every chunk boundary is exercised.
    struct Trickle<'a>(&'a [u8]);
    impl Read for Trickle<'_> {
        fn read(&mut self, out: &mut [u8]) -> io::Result<usize> {
            let Some((first, rest)) = self.0.split_first() else { return Ok(0) };
            out[0] = *first;
            self.0 = rest;
            Ok(1)
        }
    }

    #[test]
    fn lines_match_js_split() {
        let data = b"a\n\nbb\nccc";
        let mut got = Vec::new();
        for_each_line(Trickle(data), |i, o, l| got.push((i, o, l.to_vec()))).unwrap();
        assert_eq!(got, [(0, 0, b"a".to_vec()), (1, 2, vec![]), (2, 3, b"bb".to_vec()), (3, 6, b"ccc".to_vec())]);
    }

    #[test]
    fn lines_longer_than_a_chunk() {
        let long = vec![b'x'; CHUNK * 3 + 7];
        let data = [long.as_slice(), b"\ny\n"].concat();
        let mut got = Vec::new();
        for_each_line(data.as_slice(), |_, o, l| got.push((o, l.len()))).unwrap();
        assert_eq!(got, [(0, long.len()), (long.len() as u64 + 1, 1)]);
    }

    #[test]
    fn tolerates_what_json_parse_accepts() {
        #[derive(Deserialize)]
        struct E<'a> {
            #[serde(borrow, default)]
            a: Raw<'a>,
        }
        let mut owned;
        let e = parse_line!(E, br#"{"a":1,"a":"x\ud800y"}"#, owned).unwrap();
        assert_eq!(e.a.str().unwrap(), "x\u{fffd}y");
        let e = parse_line!(E, b"{\"a\":\"\xff\"}", owned).unwrap();
        assert_eq!(e.a.str().unwrap(), "\u{fffd}");
        let e = parse_line!(E, r#"{"a":"\ud83d\ude00"}"#.as_bytes(), owned).unwrap();
        assert_eq!(e.a.str().unwrap(), "😀");
        assert!(parse_line!(E, b"[1]", owned).is_none());
        assert!(parse_line!(E, br#"{"a":"#, owned).is_none());
    }
}
