//! Light BattleResults scan — the replay list's per-replay verdict without
//! the full decode.
//!
//! [`scan_battle_results`] decrypts and inflates the packet stream exactly
//! like [`super::decode_replay`] (same Blowfish / XOR chain, same zlib
//! stream, same decompression cap), but walks the frames ONLY for the
//! BattleResults packet (0x22): every other frame is skipped by its size,
//! nothing is allocated beyond the stream buffers, and no position / entity
//! / method parsing runs. A few hundred listed replays therefore resolve
//! their win / loss verdict at a fraction of the full decode's cost — the
//! app's outcome cache (`commands/replay/outcome.rs`) pays it once per file.
//!
//! The inflation is the TOLERANT one ([`super::inflate_zlib_partial`]): a
//! stream torn mid-write keeps its decompressed prefix, so the scan never
//! fails on a cut tail — the frame loop simply stops at the last complete
//! frame, and a results packet that landed before the cut is still found.

use anyhow::Result;

/// The per-frame desync guard the full walk applies ([`super::frames`]'s
/// ceiling): a declared size beyond it ends the scan instead of trusting a
/// corrupt header.
use super::frames::MAX_FRAME_BYTES;
use super::{
    PACKET_BATTLE_RESULTS, decrypt_stream, inflate_zlib_partial, parse_battle_results,
    parse_version_key, read_bytes, remap_legacy_packet_id,
};

/// Scan an encrypted replay packet stream for its BattleResults (0x22)
/// payload — the JSON string of the FIRST well-formed results packet, or
/// `None` when the stream carries none (a replay whose recording stopped
/// before settlement, a legacy pre-12.6.0 capture, or an empty stream).
///
/// `client_version` is the descriptor's raw `clientVersionFromExe`
/// (`"15,8,0,13187581"`): below 12.6.0 the wire ids shift and a raw 0x22
/// is a NestedPropertyUpdate, so [`super::remap_legacy_packet_id`] applies
/// first and that packet is never misread as results. `None` assumes the
/// modern layout, like [`super::decode_replay`].
///
/// Errors only where the full decode cannot inflate either (an undecodable
/// stream with nothing decompressed, or a stream over the decompression
/// cap) — the caller turns that into the "truncated" verdict.
pub fn scan_battle_results(
    packet_stream: &[u8],
    client_version: Option<&str>,
) -> Result<Option<String>> {
    let decrypted = decrypt_stream(packet_stream)?;
    let inflated = inflate_zlib_partial(&decrypted)?;
    let legacy = client_version
        .and_then(parse_version_key)
        .is_some_and(|key| key < crate::layout_tables::LEGACY_STREAM_FLOOR);
    let mut cur = 0usize;
    let mut results: Option<String> = None;
    while cur + 12 <= inflated.len() {
        // Frame header `[u32 size][u32 type][f32 time]` with walk_frames'
        // guards: a truncated header, an oversized declaration or a payload
        // running past the inflated prefix all end the scan cleanly (the
        // trailing padding / torn tail of a real capture).
        let (Some(size), Some(ptype)) = (
            read_bytes::<4>(&inflated, cur).map(u32::from_le_bytes),
            read_bytes::<4>(&inflated, cur + 4).map(u32::from_le_bytes),
        ) else {
            break;
        };
        if size as usize > MAX_FRAME_BYTES {
            break;
        }
        let payload_end = cur + 12 + size as usize;
        if payload_end > inflated.len() {
            break;
        }
        let logical_type = if legacy {
            remap_legacy_packet_id(ptype)
        } else {
            ptype
        };
        if logical_type == PACKET_BATTLE_RESULTS && results.is_none() {
            // First one wins, exactly like walk_frames: a malformed payload
            // (None) leaves the slot open for a later well-formed packet.
            results = parse_battle_results(&inflated[cur + 12..payload_end]);
        }
        cur = payload_end;
    }
    Ok(results)
}
