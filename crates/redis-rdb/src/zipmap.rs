//! The zipmap: a hash as Redis wrote it before ziplists took over — a
//! length-prefixed key, its value, and a free byte reserved for in-place
//! growth. Redis 2.x dumps only, but a dump can be old.

use crate::error::RdbError;
use crate::reader::Pairs;

pub(crate) fn decode(data: &[u8], base: u64) -> Result<Pairs, RdbError> {
    let mut pos = 1;
    let mut pairs = Vec::new();
    loop {
        let Some(key_len) = length(data, &mut pos, base)? else {
            return Ok(pairs);
        };
        let key = take(data, &mut pos, key_len, base)?.to_vec();
        let Some(value_len) = length(data, &mut pos, base)? else {
            return Err(RdbError::malformed(
                base + pos as u64,
                "a zipmap value length",
            ));
        };
        let value = take(data, &mut pos, value_len, base)?.to_vec();
        // The free byte says how much room the entry left after its value.
        let free = *data.get(pos).ok_or(RdbError::Eof {
            offset: base + pos as u64,
        })?;
        pos += 1 + usize::from(free);
        pairs.push((key, value));
    }
}

/// A key or value length; `None` is the end marker, which only a key can be.
fn length(data: &[u8], pos: &mut usize, base: u64) -> Result<Option<usize>, RdbError> {
    let offset = base + *pos as u64;
    let first = *data.get(*pos).ok_or(RdbError::Eof { offset })?;
    *pos += 1;
    match first {
        0..=253 => Ok(Some(usize::from(first))),
        254 => {
            let raw = data.get(*pos..*pos + 4).ok_or(RdbError::Eof { offset })?;
            *pos += 4;
            Ok(Some(
                u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize
            ))
        }
        _ => Ok(None),
    }
}

fn take<'a>(data: &'a [u8], pos: &mut usize, len: usize, base: u64) -> Result<&'a [u8], RdbError> {
    let offset = base + *pos as u64;
    let end = pos.checked_add(len).ok_or(RdbError::Eof { offset })?;
    let slice = data.get(*pos..end).ok_or(RdbError::Eof { offset })?;
    *pos = end;
    Ok(slice)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_a_key_and_its_value() {
        let data = [1, 1, b'k', 1, b'v', 0, 0xff];
        assert_eq!(
            decode(&data, 0).unwrap(),
            vec![(b"k".to_vec(), b"v".to_vec())]
        );
    }

    #[test]
    fn a_value_that_ends_the_map_is_not_a_key() {
        let data = [1, 1, b'k', 0xff];
        assert!(decode(&data, 0).is_err());
    }
}
