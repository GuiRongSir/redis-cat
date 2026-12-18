//! The listpack: the packed list Redis uses for hashes and sorted sets in
//! recent versions, for every quicklist node, and inside a stream. Each entry
//! carries a back-length so the pack can be walked backwards; going forwards
//! that length only has to be skipped.

use crate::error::RdbError;

/// total bytes and element count, then the entries.
const HEADER: usize = 6;

pub(crate) fn decode(data: &[u8], base: u64) -> Result<Vec<Vec<u8>>, RdbError> {
    let mut values = Vec::new();
    let mut pos = HEADER;
    loop {
        let offset = base + pos as u64;
        let byte = *data.get(pos).ok_or(RdbError::Eof { offset })?;
        if byte == 0xff {
            return Ok(values);
        }
        let (value, used) = entry(data, pos, byte, base)?;
        values.push(value);
        pos = pos
            .checked_add(used + back_length(used))
            .ok_or(RdbError::Eof { offset })?;
    }
}

/// How many bytes the back-length itself takes, given the entry it follows.
fn back_length(entry: usize) -> usize {
    match entry {
        0..=127 => 1,
        128..=16_383 => 2,
        16_384..=2_097_151 => 3,
        2_097_152..=268_435_455 => 4,
        _ => 5,
    }
}

fn entry(data: &[u8], pos: usize, byte: u8, base: u64) -> Result<(Vec<u8>, usize), RdbError> {
    let offset = base + pos as u64;
    match byte {
        0x00..=0x7f => Ok((byte.to_string().into_bytes(), 1)),
        0x80..=0xbf => {
            let len = usize::from(byte & 0x3f);
            Ok((slice(data, pos + 1, len, offset)?.to_vec(), 1 + len))
        }
        0xc0..=0xdf => {
            let next = at(data, pos + 1, offset)?;
            let raw = (i32::from(byte & 0x1f) << 8) | i32::from(next);
            let signed = (raw << 19) >> 19;
            Ok((signed.to_string().into_bytes(), 2))
        }
        0xe0..=0xef => {
            let next = at(data, pos + 1, offset)?;
            let len = (usize::from(byte & 0x0f) << 8) | usize::from(next);
            Ok((slice(data, pos + 2, len, offset)?.to_vec(), 2 + len))
        }
        0xf0 => {
            let raw = slice(data, pos + 1, 4, offset)?;
            let len = u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize;
            Ok((slice(data, pos + 5, len, offset)?.to_vec(), 5 + len))
        }
        0xf1 => {
            let raw = slice(data, pos + 1, 2, offset)?;
            let value = i16::from_le_bytes([raw[0], raw[1]]);
            Ok((value.to_string().into_bytes(), 3))
        }
        0xf2 => {
            let raw = slice(data, pos + 1, 3, offset)?;
            let value = i32::from_le_bytes([raw[0], raw[1], raw[2], 0]);
            let signed = (value << 8) >> 8;
            Ok((signed.to_string().into_bytes(), 4))
        }
        0xf3 => {
            let raw = slice(data, pos + 1, 4, offset)?;
            let value = i32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
            Ok((value.to_string().into_bytes(), 5))
        }
        0xf4 => {
            let raw = slice(data, pos + 1, 8, offset)?;
            let value = i64::from_le_bytes([
                raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7],
            ]);
            Ok((value.to_string().into_bytes(), 9))
        }
        other => Err(RdbError::malformed(
            offset,
            if other == 0xf0 {
                "a listpack length"
            } else {
                "a listpack entry"
            },
        )),
    }
}

fn at(data: &[u8], pos: usize, offset: u64) -> Result<u8, RdbError> {
    data.get(pos).copied().ok_or(RdbError::Eof {
        offset: offset + pos as u64,
    })
}

fn slice(data: &[u8], pos: usize, len: usize, offset: u64) -> Result<&[u8], RdbError> {
    let end = pos.checked_add(len).ok_or(RdbError::Eof { offset })?;
    data.get(pos..end).ok_or(RdbError::Eof { offset })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_an_integer_then_a_string() {
        let mut pack = Vec::new();
        pack.extend_from_slice(&13u32.to_le_bytes());
        pack.extend_from_slice(&2u16.to_le_bytes());
        pack.extend_from_slice(&[0x05, 0x01]);
        pack.extend_from_slice(&[0x82, b'h', b'i', 0x03]);
        pack.push(0xff);
        assert_eq!(
            decode(&pack, 0).unwrap(),
            vec![b"5".to_vec(), b"hi".to_vec()]
        );
    }

    #[test]
    fn a_pack_without_its_end_marker_is_truncated() {
        let mut pack = vec![0, 0, 0, 0, 0, 0];
        pack.extend_from_slice(&[0x05, 0x01]);
        assert!(matches!(decode(&pack, 0), Err(RdbError::Eof { .. })));
    }

    #[test]
    fn the_back_length_grows_with_the_entry() {
        assert_eq!(back_length(127), 1);
        assert_eq!(back_length(128), 2);
        assert_eq!(back_length(16_384), 3);
        assert_eq!(back_length(2_097_152), 4);
        assert_eq!(back_length(u32::MAX as usize), 5);
    }
}
