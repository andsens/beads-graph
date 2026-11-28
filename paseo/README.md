# Paseo bridge

The Paseo side of the view ↔ host protocol (`docs/contracts.md`, sections 4 and 5), as a Paseo
plugin. Kept apart from the core and the view; no shared bridge abstraction until a second bridge
exists.

| Path | What |
|---|---|
| `shared/contracts.ts` | Session schema, the plugin RPCs and subscription, settings, the metadata key |
| `server/sessions.ts` | Agent snapshot → session object (node ID from metadata, state mapping) |
| `server/bridge.ts` | Watching the daemon's agents through the SDK, starting an agent on a node, sending a message |
| `client/protocol.ts` | The postMessage messages: parsing, envelopes |
| `client/bridge.ts` | The host side of the protocol, without the DOM |
| `client/web.ts` | The iframe and `window` messaging (web only) |
| `client/use-host-bridge.ts` | The bridge wired to the plugin's RPCs, for any surface that embeds the view |
| `client/settings-screen.tsx` | Settings, and a test frame that embeds a configured view URL |

State mapping, in Paseo's own precedence: archived or closed → `done`; a pending permission →
`waiting`; an error (lifecycle or unread) → `failed`; running, initializing or background work →
`running`; anything else, a finished turn included → `idle`.

```sh
npm install
npm run typecheck
npm test
```
