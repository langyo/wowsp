//! Shared DTOs between the WoWSP Tauri shell (Rust) and the webui (TypeScript).
//!
//! Every struct here crosses the Tauri IPC boundary, so field naming uses
//! `#[serde(rename_all = "camelCase")]` to match TypeScript conventions on
//! the webui side. Keep this crate the
//! single source of truth for the wire format — when a field changes here,
//! regenerate the TS bindings (planned: ts-rs) and update the webui types.

mod arena;
mod cache;
mod capabilities;
mod chat_translate;
mod contribution;
mod decision;
pub mod download;
mod encyclopedia;
pub mod error;
mod game;
mod gateway;
mod local_battles;
mod markers;
mod match_sharing;
mod match_summary;
mod mod_hub;
mod overlay;
mod pairing;
mod playtime;
mod replay;
mod resource;
mod stats;
mod stream;
mod supporters;

pub use arena::*;
pub use cache::*;
pub use capabilities::*;
pub use chat_translate::*;
pub use contribution::*;
pub use decision::*;
pub use download::*;
pub use encyclopedia::*;
pub use error::{CommandError, CommandResult};
pub use game::*;
pub use gateway::*;
pub use local_battles::*;
pub use markers::*;
pub use match_sharing::*;
pub use match_summary::*;
pub use mod_hub::*;
pub use overlay::*;
pub use pairing::*;
pub use playtime::*;
pub use replay::*;
pub use resource::*;
pub use stats::*;
pub use stream::*;
pub use supporters::*;

#[cfg(test)]
mod tests;
