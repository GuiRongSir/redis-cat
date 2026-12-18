//! The ziplist: Redis's older packed list, which a hash, a list node and a
//! sorted set could all be stored as. Entries are read in order and rendered as
//! text, because that is how a browser shows them; whether an entry was stored
//! as an integer is an encoding detail, not a different value.

use crate::error::RdbError;

/// bytes, tail offset, entry count — the three fields before the first entry.
const HEADER: usize = 10;

pub(crate) fn decode(data: &[u8], base: u64) -> Result<Vec<Vec<u8>>, RdbError> {
    let mut values = Vec::new();
    let mut pos = HEADER;
    loop {
        let offset = base + pos as u64;
        let byte = *data.get(pos).ok_or(RdbError::Eof { offset })?;
        if byte == 0xff {
            return Ok(values);
        }
        // The previous entry's length is written before this one so the list
        // can be walked backwards; it says nothing about this entry.
        pos = if byte < 0xfe {
            pos + 1
        } else {
            let skip = data.get(pos..pos + 5).ok_or(RdbError::Eof { offset })?;
            if skip[0] != 0xfe {
                return Err(RdbError::malformed(offset, "an entry length prefix"));
            }
            pos + 5
        };

        let encoding = *data.get(pos).ok_or(RdbError::Eof {
            offset: base + pos as u64,
        })?;
        let (value, used) = entry(data, pos, encoding, base)?;
        values.push(value);
        pos += used;
    }
}

/// One entry at `pos`: the string or integer it holds, and the bytes it took
/// including its encoding byte.
fn entry(data: &[u8], pos: usize, encoding: u8, base: u64) -> Result<(Vec<u8>, usize), RdbError> {
    let offset = base + pos as u64;
    match encoding >> 6 {
        0 => {
            let len = usize::from(encoding & 0x3f);
            Ok((slice(data, pos + 1, len, offset)?.to_vec(), 1 + len))
        }
        1 => {
            let next = at(data, pos + 1, offset)?;
            let len = (usize::from(encoding & 0x3f) << 8) | usize::from(next);
            Ok((slice(data, pos + 2, len, offset)?.to_vec(), 2 + len))
        }
        _ => match encoding {
            0x80 => {
                let raw = slice(data, pos + 1, 4, offset)?;
                let len = u32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]) as usize;
                Ok((slice(data, pos + 5, len, offset)?.to_vec(), 5 + len))
            }
            0xc0 => {
                let raw = slice(data, pos + 1, 2, offset)?;
                let value = i16::from_le_bytes([raw[0], raw[1]]);
                Ok((value.to_string().into_bytes(), 3))
            }
            0xd0 => {
                let raw = slice(data, pos + 1, 4, offset)?;
                let value = i32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]);
                Ok((value.to_string().into_bytes(), 5))
            }
            0xe0 => {
                let raw = slice(data, pos + 1, 8, offset)?;
                let value = i64::from_le_bytes([
                    raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7],
                ]);
                Ok((value.to_string().into_bytes(), 9))
            }
            0xf0 => {
                let raw = slice(data, pos + 1, 3, offset)?;
                let value = i32::from_le_bytes([raw[0], raw[1], raw[2], 0]);
                let signed = (value << 8) >> 8;
                Ok((signed.to_string().into_bytes(), 4))
            }
            0xfe => {
                let raw = at(data, pos + 1, offset)?;
                Ok(((raw as i8).to_string().into_bytes(), 2))
            }
            0xf1..=0xfd => {
                let value = i64::from(encoding & 0x0f) - 1;
                Ok((value.to_string().into_bytes(), 1))
            }
            other => Err(RdbError::malformed(
                offset,
                if other == 0xf0 {
                    "an integer encoding"
                } else {
                    "an entry encoding"
                },
            )),
        },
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

    /// A ziplist holding one immediate integer (0) and one two-byte string.
    #[test]
    fn reads_integers_and_strings_in_order() {
        let mut list = Vec::new();
        list.extend_from_slice(&0u32.to_le_bytes());
        list.extend_from_slice(&0u32.to_le_bytes());
        list.extend_from_slice(&2u16.to_le_bytes());
        list.extend_from_slice(&[0x00, 0xf1]);
        list.extend_from_slice(&[0x02, 0x02, b'h', b'i']);
        list.push(0xff);
        assert_eq!(
            decode(&list, 0).unwrap(),
            vec![b"0".to_vec(), b"hi".to_vec()]
        );
    }

    #[test]
    fn a_list_without_its_end_marker_is_truncated() {
        let mut list = Vec::new();
        list.extend_from_slice(&[0; 10]);
        list.extend_from_slice(&[0x00, 0xf1]);
        assert!(matches!(decode(&list, 0), Err(RdbError::Eof { .. })));
    }
}
