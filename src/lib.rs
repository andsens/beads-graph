//! The core of beads-graph: the seam to the issue tracker ([`tracker`]), its br implementation ([`br`]) and the HTTP
//! server for the view ([`serve`]).
pub mod annotations;
pub mod br;
pub mod dev;
pub mod serve;
pub mod tracker;
