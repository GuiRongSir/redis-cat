//! The ten bytes that close every `DUMP` payload: the RDB version that wrote the
//! value, then a CRC64 over everything in front of it.
//!
//! `RESTORE` reads that version, compares it with the one its own build writes,
//! and turns the whole payload away when the stamp is higher — “DUMP payload
//! version or checksum are wrong”, about a key that is perfectly intact. The
//! number is never consulted again: the value behind it is decoded by the type
//! byte that opens the payload, and Redis has never dropped a type it once
//! wrote. So the stamp says which build serialized the bytes, not what they are,
//! and lowering it is what lets a dump taken from a newer Redis enter an older
//! one.

use crate::dump::KeyDump;

/// Redis 5.0 and 6.x stamp payloads with 9, 7.0 with 10, 7.2 with 11 and 7.4
/// with 12. Nine is the highest number every server Redis Cat still speaks to
/// will read, and a lower stamp is never refused — `RESTORE` compares one way,
/// so a payload that enters a 7.x instance under this stamp is read as readily
/// as one that enters a 6.x instance.
pub const READABLE_VERSION: u16 = 9;

/// The version (2 bytes) and checksum (8 bytes) at the end of a payload.
const TRAILER: usize = 10;
const CHECKSUM: usize = 8;

/// Why a payload cannot be handed to a server at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PayloadFault {
    /// Shorter than the trailer every payload ends with.
    Truncated,
    /// The checksum does not describe the bytes in front of it.
    Checksum,
}

impl PayloadFault {
    /// What to tell the person holding the file. Neither sentence names a
    /// server, because no server was asked.
    pub fn sentence(self) -> &'static str {
        match self {
            Self::Truncated => "the payload in the file stops short of its version and checksum",
            Self::Checksum => {
                "the payload in the file is damaged: its bytes no longer match its checksum"
            }
        }
    }
}

/// The RDB version a payload says wrote it.
pub fn version(payload: &[u8]) -> Option<u16> {
    let at = payload.len().checked_sub(TRAILER)?;
    Some(u16::from_le_bytes([payload[at], payload[at + 1]]))
}

/// The payload with a stamp an older server will read, or `None` when it already
/// carries one it will read.
///
/// Only the two version bytes change: the value behind them is copied through
/// untouched, and the checksum is recomputed over the result so the server's own
/// verification still passes. The checksum is also checked on the way in, so a
/// file that rotted on disk is reported as rot rather than as a version gap.
pub fn lower_version(payload: &[u8]) -> Result<Option<Vec<u8>>, PayloadFault> {
    let found = version(payload).ok_or(PayloadFault::Truncated)?;
    let carried = carried_checksum(payload).ok_or(PayloadFault::Truncated)?;
    if carried != crc64(&payload[..payload.len() - CHECKSUM]) {
        return Err(PayloadFault::Checksum);
    }
    if found <= READABLE_VERSION {
        return Ok(None);
    }
    let stamped_at = payload.len() - TRAILER;
    let mut lowered = payload[..payload.len() - CHECKSUM].to_vec();
    lowered[stamped_at..stamped_at + 2].copy_from_slice(&READABLE_VERSION.to_le_bytes());
    let checksum = crc64(&lowered);
    lowered.extend_from_slice(&checksum.to_le_bytes());
    Ok(Some(lowered))
}

fn carried_checksum(payload: &[u8]) -> Option<u64> {
    let bytes = payload.get(payload.len().checked_sub(CHECKSUM)?..)?;
    Some(u64::from_le_bytes(bytes.try_into().ok()?))
}

/// Redis' checksum: the catalogue's `CRC-64/REDIS`, whose polynomial is quoted
/// unreversed while every step below runs reflected — hence the bit flip.
const POLY: u64 = 0xad93_d235_94c9_35a9u64.reverse_bits();

fn crc64(bytes: &[u8]) -> u64 {
    let mut crc: u64 = 0;
    for &byte in bytes {
        crc ^= u64::from(byte);
        for _ in 0..8 {
            crc = if crc & 1 == 1 {
                (crc >> 1) ^ POLY
            } else {
                crc >> 1
            };
        }
    }
    crc
}

impl KeyDump {
    /// Restamp the payload for a server whose own RDB version is unknown, and
    /// report a payload that is damaged rather than versioned. One call per key,
    /// before the batch is handed to `RESTORE`.
    pub fn make_readable(&mut self) -> Result<(), PayloadFault> {
        match lower_version(&self.payload)? {
            Some(lowered) => {
                self.payload = lowered;
                Ok(())
            }
            None => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use rediscat_sdk::KeyType;

    use super::*;

    /// A payload as a server would have written it: body, version, checksum.
    fn stamped(body: &[u8], version: u16) -> Vec<u8> {
        let mut payload = body.to_vec();
        payload.extend_from_slice(&version.to_le_bytes());
        let checksum = crc64(&payload);
        payload.extend_from_slice(&checksum.to_le_bytes());
        payload
    }

    #[test]
    fn the_checksum_is_the_one_redis_verifies() {
        assert_eq!(crc64(b""), 0);
        // The catalogue's check value for CRC-64/REDIS.
        assert_eq!(crc64(b"123456789"), 0xe9c6_d914_c4b8_d9ca);
    }

    #[test]
    fn a_payload_reports_the_version_that_wrote_it() {
        assert_eq!(version(&stamped(b"\x00\x01", 12)), Some(12));
        assert_eq!(version(&stamped(b"", 9)), Some(9));
        assert_eq!(version(b"\x00\x01\x02"), None, "shorter than a trailer");
    }

    #[test]
    fn a_newer_stamp_is_lowered_and_the_checksum_follows() {
        let body = b"\x00\x03abc";
        let original = stamped(body, 12);
        let lowered = lower_version(&original)
            .expect("intact")
            .expect("stamped by a newer Redis");

        assert_eq!(lowered.len(), original.len());
        assert_eq!(
            &lowered[..body.len()],
            &body[..],
            "the value itself is untouched"
        );
        assert_eq!(version(&lowered), Some(READABLE_VERSION));
        assert_eq!(
            carried_checksum(&lowered),
            Some(crc64(&lowered[..lowered.len() - CHECKSUM])),
            "the server recomputes this before it stores anything",
        );
        // Reading the result again finds nothing left to do.
        assert_eq!(lower_version(&lowered).expect("intact"), None);
    }

    #[test]
    fn a_stamp_an_older_server_already_reads_is_left_alone() {
        let payload = stamped(b"\x00\x01", READABLE_VERSION);
        assert_eq!(lower_version(&payload).expect("intact"), None);
    }

    #[test]
    fn a_payload_shorter_than_its_trailer_is_named_as_truncated() {
        assert_eq!(lower_version(b"\x00\x01"), Err(PayloadFault::Truncated));
        assert!(PayloadFault::Truncated.sentence().contains("stops short"));
    }

    #[test]
    fn a_flipped_byte_is_caught_before_a_server_sees_it() {
        let mut payload = stamped(b"\x00\x01", 12);
        payload[1] ^= 0x40;
        assert_eq!(lower_version(&payload), Err(PayloadFault::Checksum));
        assert!(PayloadFault::Checksum.sentence().contains("damaged"));
    }

    #[test]
    fn a_dump_is_restamped_where_it_sits() {
        let mut dump = KeyDump {
            key: "cache:1".into(),
            key_type: KeyType::String,
            ttl_ms: 0,
            payload: stamped(b"\x00\x00", 12),
        };
        dump.make_readable().expect("intact");
        assert_eq!(version(&dump.payload), Some(READABLE_VERSION));
        assert_eq!(dump.key, "cache:1", "only the payload moves");
    }
}
