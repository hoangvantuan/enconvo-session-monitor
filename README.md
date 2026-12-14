# Session Monitor

An Enconvo Space that shows, live and read-only, the requests and responses of every agent session on this computer.

## Sources

| Source | Where it reads | Notes |
|---|---|---|
| Claude Code | `~/.claude/projects/**/*.jsonl` (subagents included) | Full transcript; files are read incrementally |
| Enconvo agents | `~/.config/enconvo/.support/message_manager/db` | Includes chats synced from your other devices |
| opencode | `~/.local/share/opencode/opencode.db` | |
| Antigravity | `~/.gemini/antigravity-cli/conversations/*.db` | Protobuf without a schema: text is extracted best-effort; times are the file's |

A source that isn't installed on a computer is skipped. Each computer shows its own sessions; the Space keeps no copy of the data.

## Tools

- `get_data` — session list (filter by `source`, `q`, `subagents`, `limit`)
- `get_messages` — one session's blocks; pass back `cursor` for only what's new
- `get_feed` — newest blocks across sessions active in the last N minutes
- `refresh` — re-read the session list now

The page polls while visible (feed 4 s, open session 2 s, list 8 s) and stops when hidden.

## Requirements

Node 22.5+ (uses the built-in `node:sqlite`). No npm packages.

## Install

```
enconvo plugin validate && enconvo plugin install .
```
