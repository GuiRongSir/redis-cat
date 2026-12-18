//! A cursor over the bytes of one dump, with the two ways RDB spells a length.

use crate::error::RdbError;

/// A hash's field/value pairs, as every encoding of one decodes to.
pub(crate) type Pairs = Vec<(Vec<u8>, Vec<u8>)>;

/// A length as the format writes it: either a count, or one of the inline
/// encodings a string uses for small integers and compressed blobs.
pub(crate) enum Length {
    Count(u64),
    Encoded(u8),
}

/// A dump is read into memory once and walked from there: the alternative is a
/// reader that seeks, and every decoder would then have to be fallible in a way
/// a slice already is. The cap keeps a corrupt length prefix from asking for
/// more memory than the file itself could explain.
const MAX_STRING: usize = 512 * 1024 * 1024;

pub(crate) struct Cursor<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    pub(crate) fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    pub(crate) fn pos(&self) -> u64 {
        self.pos as u64
    }

    pub(crate) fn seek(&mut self, pos: u64) -> Result<(), RdbError> {
        let pos = usize::try_from(pos).map_err(|_| RdbError::Eof { offset: pos })?;
        if pos > self.data.len() {
            return Err(RdbError::Eof { offset: pos as u64 });
        }
        self.pos = pos;
        Ok(())
    }

    pub(crate) fn byte(&mut self) -> Result<u8, RdbError> {
        let byte = *self
            .data
            .get(self.pos)
            .ok_or(RdbError::Eof { offset: self.pos() })?;
        self.pos += 1;
        Ok(byte)
    }

    pub(crate) fn peek(&self) -> Option<u8> {
        self.data.get(self.pos).copied()
    }

    pub(crate) fn bytes(&mut self, len: usize) -> Result<&'a [u8], RdbError> {
        let offset = self.pos;
        let end = offset.checked_add(len).ok_or(RdbError::Eof {
            offset: offset as u64,
        })?;
        let slice = self.data.get(offset..end).ok_or(RdbError::Eof {
            offset: offset as u64,
        })?;
        self.pos = end;
        Ok(slice)
    }

    pub(crate) fn u32_le(&mut self) -> Result<u32, RdbError> {
        let raw = self.bytes(4)?;
        Ok(u32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]]))
    }

    pub(crate) fn u64_le(&mut self) -> Result<u64, RdbError> {
        let raw = self.bytes(8)?;
        Ok(u64::from_le_bytes([
            raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7],
        ]))
    }

    pub(crate) fn u32_be(&mut self) -> Result<u32, RdbError> {
        let raw = self.bytes(4)?;
        Ok(u32::from_be_bytes([raw[0], raw[1], raw[2], raw[3]]))
    }

    pub(crate) fn u64_be(&mut self) -> Result<u64, RdbError> {
        let raw = self.bytes(8)?;
        Ok(u64::from_be_bytes([
            raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7],
        ]))
    }

    /// A length that has to be a count: the caller is about to read that many
    /// items, so an inline encoding is a malformed file rather than a value.
    pub(crate) fn count(&mut self) -> Result<u64, RdbError> {
        match self.length()? {
            Length::Count(count) => Ok(count),
            Length::Encoded(_) => Err(RdbError::malformed(
                self.pos(),
                "an inline string encoding where a count belongs",
            )),
        }
    }

    /// A length as it is written, keeping the inline encoding for the caller to
    /// interpret — only a string has a meaning for those.
    pub(crate) fn length(&mut self) -> Result<Length, RdbError> {
        let offset = self.pos();
        let first = self.byte()?;
        match first >> 6 {
            0 => Ok(Length::Count(u64::from(first & 0x3f))),
            1 => {
                let next = self.byte()?;
                Ok(Length::Count(
                    (u64::from(first & 0x3f) << 8) | u64::from(next),
                ))
            }
            2 => match first {
                0x80 => Ok(Length::Count(u64::from(self.u32_be()?))),
                0x81 => Ok(Length::Count(self.u64_be()?)),
                other => Err(RdbError::malformed(
                    offset,
                    if other == 0x82 || other == 0x83 {
                        "a reserved length form"
                    } else {
                        "a length prefix"
                    },
                )),
            },
            _ => Ok(Length::Encoded(first & 0x3f)),
        }
    }

    /// A string as RDB writes one: a byte run, a small integer rendered as
    /// text, or an LZF block that expands to the run it replaced.
    pub(crate) fn string(&mut self) -> Result<Vec<u8>, RdbError> {
        let offset = self.pos();
        match self.length()? {
            Length::Count(count) => {
                let len = usize_of(count, offset)?;
                if len > MAX_STRING {
                    return Err(RdbError::malformed(
                        offset,
                        "a string longer than this client reads",
                    ));
                }
                Ok(self.bytes(len)?.to_vec())
            }
            Length::Encoded(0) => {
                let value = self.byte()? as i8;
                Ok(value.to_string().into_bytes())
            }
            Length::Encoded(1) => {
                let raw = self.bytes(2)?;
                Ok(i16::from_le_bytes([raw[0], raw[1]])
                    .to_string()
                    .into_bytes())
            }
            Length::Encoded(2) => {
                let raw = self.bytes(4)?;
                Ok(i32::from_le_bytes([raw[0], raw[1], raw[2], raw[3]])
                    .to_string()
                    .into_bytes())
            }
            Length::Encoded(3) => {
                let compressed = self.count()?;
                let expanded = self.count()?;
                let compressed = usize_of(compressed, offset)?;
                let expanded = usize_of(expanded, offset)?;
                if expanded > MAX_STRING {
                    return Err(RdbError::malformed(
                        offset,
                        "an LZF block that expands past this client's limit",
                    ));
                }
                let input = self.bytes(compressed)?;
                lzf_decompress(input, expanded)
                    .map_err(|()| RdbError::malformed(offset, "an LZF block"))
            }
            Length::Encoded(other) => Err(RdbError::malformed(
                offset,
                if other < 3 {
                    "an integer encoding"
                } else {
                    "a string encoding"
                },
            )),
        }
    }
}

/// Counts arrive as 64-bit values and every buffer here is addressed by usize.
pub(crate) fn usize_of(count: u64, offset: u64) -> Result<usize, RdbError> {
    usize::try_from(count)
        .map_err(|_| RdbError::malformed(offset, "a count past this machine's range"))
}

/// LZF as Redis ships it: literal runs, and back-references that may overlap
/// the bytes they are producing — which is why the copy is byte by byte.
fn lzf_decompress(input: &[u8], expanded: usize) -> Result<Vec<u8>, ()> {
    let mut out: Vec<u8> = Vec::new();
    let mut index = 0usize;
    while index < input.len() {
        let control = usize::from(input[index]);
        index += 1;
        if control < 32 {
            let len = control + 1;
            let end = index.checked_add(len).ok_or(())?;
            out.extend_from_slice(input.get(index..end).ok_or(())?);
            index = end;
        } else {
            let mut len = control >> 5;
            if len == 7 {
                len += usize::from(*input.get(index).ok_or(())?);
                index += 1;
            }
            let back = ((control & 0x1f) << 8) | usize::from(*input.get(index).ok_or(())?);
            index += 1;
            let len = len + 2;
            if back + 1 > out.len() {
                return Err(());
            }
            let start = out.len() - back - 1;
            for step in 0..len {
                let byte = out[start + step];
                out.push(byte);
            }
        }
        if out.len() > expanded {
            return Err(());
        }
    }
    if out.len() != expanded {
        return Err(());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_every_length_form() {
        let data = [
            0x05, 0x40, 0x2a, 0x80, 0x00, 0x01, 0x00, 0x00, 0x81, 0, 0, 0, 0, 0, 0, 1, 0,
        ];
        let mut cursor = Cursor::new(&data);
        assert!(matches!(cursor.length().unwrap(), Length::Count(5)));
        assert!(matches!(cursor.length().unwrap(), Length::Count(42)));
        assert!(matches!(cursor.length().unwrap(), Length::Count(65_536)));
        assert!(matches!(cursor.length().unwrap(), Length::Count(256)));
    }

    #[test]
    fn reads_inline_integers_as_text() {
        let data = [0xc0, 0xff, 0xc1, 0x00, 0x80, 0xc2, 0xff, 0xff, 0xff, 0xff];
        let mut cursor = Cursor::new(&data);
        assert_eq!(cursor.string().unwrap(), b"-1");
        assert_eq!(cursor.string().unwrap(), b"-32768");
        assert_eq!(cursor.string().unwrap(), b"-1");
    }

    #[test]
    fn expands_an_lzf_back_reference() {
        let compressed = [0x02, b'a', b'b', b'c', 0x80, 0x02];
        assert_eq!(lzf_decompress(&compressed, 9).unwrap(), b"abcabcabc");
    }

    #[test]
    fn refuses_a_back_reference_before_the_output() {
        let compressed = [0x80, 0x05];
        assert!(lzf_decompress(&compressed, 6).is_err());
    }

    #[test]
    fn a_truncated_string_ends_at_the_file_boundary() {
        let data = [0x0a, b'a'];
        let mut cursor = Cursor::new(&data);
        assert!(matches!(cursor.string(), Err(RdbError::Eof { .. })));
    }
}
