//! The intset: a set of small integers, kept sorted and packed at two, four or
//! eight bytes each. Every member is rendered as text, like the other
//! encodings do, so the browser does not have to know how it was stored.

use crate::error::RdbError;

pub(crate) fn decode(data: &[u8], base: u64) -> Result<Vec<Vec<u8>>, RdbError> {
    let offset = base;
    let width = raw_u32(data, 0, offset)? as usize;
    let count = raw_u32(data, 4, offset)? as usize;
    if !matches!(width, 2 | 4 | 8) {
        return Err(RdbError::malformed(offset, "an intset member width"));
    }
    let mut values = Vec::new();
    let mut pos = 8;
    for _ in 0..count {
        let raw = data.get(pos..pos + width).ok_or(RdbError::Eof {
            offset: base + pos as u64,
        })?;
        let value = match width {
            2 => i64::from(i16::from_le_bytes([raw[0], raw[1]])),
            4 => i64::from(i32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]])),
            _ => i64::from_le_bytes([
                raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7],
            ]),
        };
        values.push(value.to_string().into_bytes());
        pos += width;
    }
    Ok(values)
}

fn raw_u32(data: &[u8], pos: usize, offset: u64) -> Result<u32, RdbError> {
    let raw = data.get(pos..pos + 4).ok_or(RdbError::Eof { offset })?;
    Ok(u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_signed_members_at_their_width() {
        let mut set = Vec::new();
        set.extend_from_slice(&2u32.to_le_bytes());
        set.extend_from_slice(&3u32.to_le_bytes());
        set.extend_from_slice(&5i16.to_le_bytes());
        set.extend_from_slice(&(-3i16).to_le_bytes());
        set.extend_from_slice(&0i16.to_le_bytes());
        assert_eq!(
            decode(&set, 0).unwrap(),
            vec![b"5".to_vec(), b"-3".to_vec(), b"0".to_vec()]
        );
    }

    #[test]
    fn refuses_a_width_the_format_never_writes() {
        let mut set = Vec::new();
        set.extend_from_slice(&3u32.to_le_bytes());
        set.extend_from_slice(&0u32.to_le_bytes());
        assert!(decode(&set, 0).is_err());
    }
}
