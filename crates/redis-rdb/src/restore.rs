//! Turning a walked value back into the payload `RESTORE` expects.
//!
//! A payload starts with the object type byte and carries on with the value's own
//! serialized bytes, the version that wrote them as two little-endian bytes, and
//! a CRC64 over all of it. The bytes a dump file holds for a value are the same
//! bytes a `DUMP` would have written after that type byte, so a restore copies
//! them straight out of the file instead of re-encoding a value this reader only
//! knows how to count.

/// Redis' checksum: the catalogue's `CRC-64/REDIS`, whose polynomial is quoted
/// unreversed while every step below runs reflected — hence the bit flip.
const POLY: u64 = 0xad93_d235_94c9_35a9u64.reverse_bits();

/// The checksum `RESTORE` recomputes before it stores anything.
pub(crate) fn crc64(bytes: &[u8]) -> u64 {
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

/// One value's `DUMP` payload, ready for `RESTORE`.
///
/// `RESTORE` reads the leading byte as the object type and decodes what follows
/// with that type's own reader, so a payload without it is read as something it
/// is not — usually a stream, and then refused as `Bad data format`.
pub(crate) fn dump_payload(type_code: u8, value: &[u8], version: u32) -> Vec<u8> {
    let mut payload = Vec::with_capacity(value.len() + 11);
    payload.push(type_code);
    payload.extend_from_slice(value);
    let version = u16::try_from(version).unwrap_or(u16::MAX);
    payload.extend_from_slice(&version.to_le_bytes());
    let checksum = crc64(&payload);
    payload.extend_from_slice(&checksum.to_le_bytes());
    payload
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_checksum_is_the_one_redis_verifies() {
        assert_eq!(crc64(b""), 0);
        // The catalogue's check value for CRC-64/REDIS.
        assert_eq!(crc64(b"123456789"), 0xe9c6_d914_c4b8_d9ca);
    }

    #[test]
    fn a_payload_is_the_type_its_value_then_its_version_and_checksum() {
        let payload = dump_payload(4, b"\x00\x01\x02", 11);
        assert_eq!(payload.len(), 1 + 3 + 2 + 8);
        assert_eq!(payload[0], 4);
        assert_eq!(&payload[1..4], b"\x00\x01\x02");
        assert_eq!(&payload[4..6], &11u16.to_le_bytes());
        let stamped = crc64(&payload[..6]);
        assert_eq!(&payload[6..], &stamped.to_le_bytes());
    }

    #[test]
    fn a_version_past_two_bytes_still_writes_one() {
        let payload = dump_payload(0, b"x", 70_000);
        assert_eq!(&payload[2..4], &u16::MAX.to_le_bytes());
    }
}
