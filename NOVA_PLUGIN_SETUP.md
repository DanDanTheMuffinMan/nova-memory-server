# Nova continuity setup (replaces the Nova custom GPT)

OpenAI retired custom GPTs on 2026-12-11. GPT Actions, the OpenAPI calls the Nova custom
GPT used to reach this server, did not carry over. What replaces them:

| Custom GPT piece | Replacement |
| --- | --- |
| GPT instructions | `plugin/nova/skills/nova-continuity/SKILL.md` |
| Knowledge files | `plugin/nova/skills/nova-continuity/references/` |
| Actions (`/openapi.json`) | `mcp-server.js`, an MCP server with five memory tools |
| Memory lost on restart | `NOVA_DATA_FILE`, which saves memory and journal to disk |

The intended benefit is the same as before, only wider: Nova remembers Daniel across
conversations, and now across every assistant that speaks MCP.

## 1. Run the memory server with saved memory

```bash
npm ci
export NOVA_MEMORY_API_KEY="$(openssl rand -hex 32)"   # store it in a secret manager or Keychain
NOVA_DATA_FILE="$HOME/.unova/nova-memory.json" npm start
```

The memory server rejects every memory call without `Authorization: Bearer $NOVA_MEMORY_API_KEY`.
`mcp-server.js` reads the same variable and sends it for you, so give each MCP client
that key through its private env, never in chat or a committed file.

Without `NOVA_DATA_FILE` the server keeps memory only until it stops, as before.
The file is written with owner-only permissions (0600).

## 2. Connect an assistant

The MCP server exposes these tools:

| Tool | What it does |
| --- | --- |
| `nova_continuity_brief` | Recent memories and journal entries, for the start of a conversation |
| `nova_recall` | Search memory by keyword |
| `nova_remember` | Save a fact, preference or decision |
| `nova_journal_read` | Read recent journal entries |
| `nova_journal_write` | Save a recap or note |

Keyboard, mouse and screen control are not exposed to assistants. Those HTTP endpoints
stay for UNOVA's own local agents.

### Local clients (Claude Desktop, Claude Code, Codex, Cursor)

Use stdio. Copy `plugin/nova/mcp.json` into the client's MCP config and set the absolute
path to `mcp-server.js`. For example, Claude Code:

```bash
claude mcp add nova-continuity -e NOVA_MEMORY_URL=http://localhost:3000 -e NOVA_MEMORY_API_KEY -- node "$PWD/mcp-server.js"
```

Codex (`~/.codex/config.toml`):

```toml
[mcp_servers.nova-continuity]
command = "node"
args = ["/ABSOLUTE/PATH/TO/nova-memory-server/mcp-server.js"]
env_vars = ["NOVA_MEMORY_API_KEY"]
env = { NOVA_MEMORY_URL = "http://localhost:3000" }
```

Then add the skill in `plugin/nova/skills/nova-continuity/` to the client's skills, or
paste its body into the project instructions.

### Remote clients that send a bearer header

```bash
export NOVA_MCP_TOKEN="$(openssl rand -hex 24)"
npm run mcp:http            # listens on 127.0.0.1:3333/mcp
cloudflared tunnel --url http://127.0.0.1:3333   # or ngrok http 3333
```

Clients call `https://<tunnel>/mcp` with `Authorization: Bearer $NOVA_MCP_TOKEN`.
The server refuses to start without a token of at least 24 characters, and binds to
loopback so only the tunnel can reach it.

### ChatGPT plugins

A ChatGPT plugin can include a custom MCP server, but ChatGPT only authenticates with
OAuth 2.1 (PKCE, protected-resource metadata) or no auth at all. It cannot send a static
bearer token. Because Nova's tools write personal memory, do not run them with no auth on
a public tunnel. For ChatGPT, use UNOVA's `apps/chatgpt-memory` MCP app, which already
implements ChatGPT's OAuth flow, and add the `nova-continuity` skill and reference files
to the same personal plugin. Note that it reads UNOVA's federated memory layers, not this
server's store yet (see `docs/nova/continuity.md` in the UNOVA repo).
Source: <https://developers.openai.com/plugins/build/auth>.

## 3. Check it works

```bash
npm run test:mcp
```

This starts a throwaway memory server with its own key and data file, then runs the five
tools over stdio and HTTP, checks that a wrong key or token is refused, and restarts the
memory server to confirm memory came back. CI runs it in the candidate regression workflow.

## Moving memory from the old GPT

Chats with the old Nova GPT stay in ChatGPT history. ChatGPT memory and GPT conversations
are not exported automatically. To carry facts across, paste the ones that matter into a
conversation with Nova and say "remember these"; each becomes a `nova_remember` call.
