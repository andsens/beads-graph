//! The core of beads-graph: the seam to the issue tracker ([`tracker`]), its br implementation ([`br`]) and the HTTP
//! server for the view ([`serve`]) with the layout's MCP server ([`mcp`], over [`placement`]).
pub mod annotations;
pub mod arrange;
pub mod bases;
pub mod boxes;
pub mod br;
pub mod dev;
pub mod locks;
pub mod mcp;
pub mod placement;
pub mod render;
pub mod serve;
pub mod tracker;
