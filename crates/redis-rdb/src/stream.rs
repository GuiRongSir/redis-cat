//! A stream is stored as one listpack per macro node, plus the bookkeeping the
//! consumer groups need. Only the entries are shown; the group state is walked
//! far enough to leave the cursor exactly where the next key begins.

use crate::error::RdbError;
use crate::listpack;
use crate::reader::Cursor;

/// `STREAM_ITEM_FLAG_DELETED`: a tombstone kept for the entry count.
const DELETED: i64 = 1;
/// `STREAM_ITEM_FLAG_SAMEFIELDS`: fields named once, in the master entry.
const SAME_FIELDS: i64 = 2;

pub(crate) struct StreamEntry {
    pub id: (u64, u64),
    pub fields: Vec<(Vec<u8>, Vec<u8>)>,
}

pub(crate) struct StreamContents {
    pub entries: Vec<StreamEntry>,
    /// The live entry count, which a `XDEL` keeps in step with the ids.
    pub length: u64,
}

/// The version of the stream layout is the RDB type code: 15 is the original,
/// 19 added the first and last deleted ids, 21 added consumer activity times.
pub(crate) fn decode(cursor: &mut Cursor, type_code: u8) -> Result<StreamContents, RdbError> {
    let nodes = cursor.count()?;
    let mut entries = Vec::new();
    for _ in 0..nodes {
        // The radix key is a stream id, and the format writes it as a raw
        // string: a length prefix, then the two big-endian halves.
        let raw = cursor.string()?;
        if raw.len() != 16 {
            return Err(RdbError::malformed(
                cursor.pos(),
                "a stream node id that is not sixteen bytes",
            ));
        }
        let master_ms = be_u64(&raw[0..8]);
        let master_seq = be_u64(&raw[8..16]);
        let base = cursor.pos();
        let pack = cursor.string()?;
        read_node(&pack, base, master_ms, master_seq, &mut entries)?;
    }

    let length = cursor.count()?;
    let _last_id = (cursor.count()?, cursor.count()?);
    if type_code >= 19 {
        let _first_id = (cursor.count()?, cursor.count()?);
        let _max_deleted = (cursor.count()?, cursor.count()?);
        let _entries_added = cursor.count()?;
    }

    let groups = cursor.count()?;
    for _ in 0..groups {
        let _name = cursor.string()?;
        let _last_delivered = (cursor.count()?, cursor.count()?);
        if type_code >= 19 {
            let _entries_read = cursor.count()?;
        }
        let pending = cursor.count()?;
        for _ in 0..pending {
            let _id = cursor.bytes(16)?;
            let _delivered_at = cursor.bytes(8)?;
            let _deliveries = cursor.count()?;
        }
        let consumers = cursor.count()?;
        for _ in 0..consumers {
            let _name = cursor.string()?;
            let _seen_at = cursor.bytes(8)?;
            if type_code >= 21 {
                let _active_at = cursor.bytes(8)?;
            }
            let own = cursor.count()?;
            for _ in 0..own {
                let _id = cursor.bytes(16)?;
            }
        }
    }

    Ok(StreamContents { entries, length })
}

/// One macro node: its master entry names the fields every later entry reuses,
/// and each entry stores its id as a delta from the master's.
fn read_node(
    pack: &[u8],
    base: u64,
    master_ms: u64,
    master_seq: u64,
    out: &mut Vec<StreamEntry>,
) -> Result<(), RdbError> {
    let items = listpack::decode(pack, base)?;
    let offset = base;
    let mut index = 0usize;
    let _count = number(&items, &mut index, offset)?;
    let _deleted = number(&items, &mut index, offset)?;
    let fields = usize_of(number(&items, &mut index, offset)?, offset)?;
    let mut master_fields = Vec::with_capacity(fields.min(64));
    for _ in 0..fields {
        master_fields.push(items.get(index).cloned().ok_or(RdbError::Eof { offset })?);
        index += 1;
    }
    // A zero closes the master entry.
    let _terminator = number(&items, &mut index, offset)?;

    while index < items.len() {
        let flags = number(&items, &mut index, offset)?;
        let ms_delta = number(&items, &mut index, offset)?;
        let seq_delta = number(&items, &mut index, offset)?;
        let id = if ms_delta == 0 {
            (master_ms, master_seq.wrapping_add(seq_delta as u64))
        } else {
            (master_ms.wrapping_add(ms_delta as u64), seq_delta as u64)
        };
        let same_fields = flags & SAME_FIELDS != 0;
        let field_count = if same_fields {
            master_fields.len()
        } else {
            usize_of(number(&items, &mut index, offset)?, offset)?
        };
        let mut entry = Vec::with_capacity(field_count.min(64));
        for field in 0..field_count {
            let name = if same_fields {
                master_fields
                    .get(field)
                    .cloned()
                    .ok_or(RdbError::Eof { offset })?
            } else {
                let name = items.get(index).cloned().ok_or(RdbError::Eof { offset })?;
                index += 1;
                name
            };
            let value = items.get(index).cloned().ok_or(RdbError::Eof { offset })?;
            index += 1;
            entry.push((name, value));
        }
        // The trailer counts this entry's own elements, for backwards walks.
        let _trailer = number(&items, &mut index, offset)?;
        if flags & DELETED == 0 {
            out.push(StreamEntry { id, fields: entry });
        }
    }
    Ok(())
}

fn number(items: &[Vec<u8>], index: &mut usize, offset: u64) -> Result<i64, RdbError> {
    let raw = items.get(*index).ok_or(RdbError::Eof { offset })?;
    *index += 1;
    std::str::from_utf8(raw)
        .ok()
        .and_then(|text| text.parse().ok())
        .ok_or(RdbError::malformed(offset, "a stream entry number"))
}

fn usize_of(value: i64, offset: u64) -> Result<usize, RdbError> {
    usize::try_from(value).map_err(|_| RdbError::malformed(offset, "a negative stream count"))
}

fn be_u64(raw: &[u8]) -> u64 {
    u64::from_be_bytes([
        raw[0], raw[1], raw[2], raw[3], raw[4], raw[5], raw[6], raw[7],
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One listpack entry: an integer or a string, followed by its back-length.
    fn int(value: i64) -> Vec<u8> {
        vec![value as u8, 0x01]
    }

    fn text(value: &str) -> Vec<u8> {
        let mut entry = vec![0x80 | value.len() as u8];
        entry.extend_from_slice(value.as_bytes());
        entry.push(0x01);
        entry
    }

    fn listpack_of(entries: &[Vec<u8>]) -> Vec<u8> {
        let mut pack = Vec::new();
        pack.extend_from_slice(&0u32.to_le_bytes());
        pack.extend_from_slice(&0u16.to_le_bytes());
        for entry in entries {
            pack.extend_from_slice(entry);
        }
        pack.push(0xff);
        pack
    }

    #[test]
    fn one_entry_reads_back_with_its_master_fields() {
        let mut items = vec![
            int(1), // count
            int(0), // deleted
            int(2), // fields
        ];
        items.push(text("name"));
        items.push(text("kind"));
        items.push(int(0)); // master entry terminator
        items.push(int(SAME_FIELDS));
        items.push(int(0)); // ms delta
        items.push(int(5)); // seq delta
        items.push(text("a"));
        items.push(text("b"));
        items.push(int(5)); // trailer
        let pack = listpack_of(&items);

        let mut entries = Vec::new();
        read_node(&pack, 0, 1_500, 0, &mut entries).unwrap();
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].id, (1_500, 5));
        assert_eq!(entries[0].fields[0], (b"name".to_vec(), b"a".to_vec()));
        assert_eq!(entries[0].fields[1], (b"kind".to_vec(), b"b".to_vec()));
    }

    #[test]
    fn a_tombstone_is_read_but_not_listed() {
        let mut items = vec![int(0), int(1), int(1)];
        items.push(text("field"));
        items.push(int(0));
        items.push(int(DELETED | SAME_FIELDS));
        items.push(int(0));
        items.push(int(1));
        items.push(text("gone"));
        items.push(int(4));
        let pack = listpack_of(&items);

        let mut entries = Vec::new();
        read_node(&pack, 0, 1, 0, &mut entries).unwrap();
        assert!(entries.is_empty());
    }
}
