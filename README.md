# Agent Maker for Buzz

A [Buzz](https://github.com/block/buzz-app) plugin that lets a community's admins, owners and named editors make, edit, pause and retire the
agents a host computer runs, from their own Buzz, by asking one agent: the **Agent Maker**.

Buzz lets only the computer holding an agent's key change that agent. With a shared host (a spare computer that
runs the team's agents under one account), that means someone has to sit at that computer for every change. With
this plugin installed in the host's Buzz:

- Ask how any hosted agent works, including the Maker itself. The Maker uses `maker_describe` to explain it.
  Authorized members can change other hosted agents by chat, with no git.
- An authorized member @mentions the Agent Maker in a channel: "make an agent called Weekly digest that ...; anyone may wake
  it". The Maker drafts the change and shows it back with a code.
- The same person replies in the thread `@Agent Maker confirm <code>`. Only then is the change made, through Buzz's
  own agents service on the host, so the result is an ordinary Buzz agent.
- The Maker adds the new agent to the channel. People on its wake list can now @mention it.

## What it guarantees

- **Admins, owners and named editors.** The Maker accepts changes from community admins and owners, and from
  people the host names as editors who appear on the relay-signed roster. Only the Maker can call its tools.
- **Confirmed by the asker, checked by code.** The plugin reads the confirming message from the relay itself: same
  person, same thread, after the proposal, within 30 minutes, the exact code, once. The model's word is never
  enough.
- **Who may wake each agent.** Buzz starts an agent's turn only for its owner. The plugin also wakes each made agent
  for the people on its wake list (`"community"` for any member, or named members), kept in
  `~/.buzz-agent-maker/wake.json`. Direct messages stay owner-only.
- **No keys in chat or files.** The plugin never asks for, stores or prints a key. The optional MCP key is read at
  call time from an environment variable by `host/mcp-key.mjs`.
- **Undo for every change.** `host/maker-host.mjs` keeps the settings before each change and writes
  `~/.buzz-agent-maker/changes.md` with how to undo it. A retired agent's settings are saved so it can be made again
  (as a new identity).
- **A tool lock.** `gate/tool-gate.mjs` is a Claude Code PreToolUse hook: the host's agents get only the tools it
  lists (no shell, files or web by default), and only the Agent Maker gets the maker tools.

## Optional: a shared MCP server for the agents

Set `mcp.url` (and `mcp.keyEnv`, the name of an environment variable holding a bearer key) in the config, and add
the server's origin to the manifest's `networkOrigins`. Every agent on the host then gets `mcp_tools` (list) and
`mcp_call` (run one tool), against that server.

## Install on the host

Requirements: Buzz Desktop 1.0.11 or later on the host, Node 18+, and an agent type that runs your agents (for
example a Claude subscription harness plugin; its type key goes in `agentType`).

1. Copy this repository to the host. In `plugin/manifest.json`, replace `REPLACE_WITH_ABSOLUTE_PATH` with the
   folder's absolute path, and set or remove `networkOrigins`.
2. Make `~/.buzz-agent-maker/`, copy `config.example.json` there as `config.json`, set `agentType`, and copy
   `maker-instructions.example.md` there as `maker-instructions.md`. In `editors`, list 64-hex member pubkeys or objects with a
   `pubkey` and optional `name`. Set `syncInstructions` to `true` to keep the Maker's own instructions in sync
   with that file when the plugin starts or the relay or agent state updates.
3. Point the host's agents at the tool lock: in the Claude config they use, add `settings.example.json`'s deny list
   and hook (with the gate's absolute path).
4. In the host's Buzz: Settings, Plugins, Manage plugins, Add, Browse, and pick the `plugin` folder. With
   `bootstrap: true` the plugin makes the Agent Maker on its first start, then turns bootstrap off.
5. Add the Agent Maker to a channel the admins use.

Changing the plugin's files later takes effect after Settings, Plugins, the plugin, **Update**.

## Files

| Path | What |
| --- | --- |
| `plugin/` | The Buzz plugin (`manifest.json`, `plugin.js`) |
| `host/maker-host.mjs` | Host-side writes: wake list, saved settings, change log |
| `host/mcp-key.mjs` | Reads the optional MCP key from the environment at call time |
| `gate/tool-gate.mjs` | Claude Code PreToolUse hook for the host's agents |
| `config.example.json`, `maker-instructions.example.md`, `settings.example.json` | Starting files |

## Limits

- Buzz's agents service is used directly; Buzz marks parts of the agent plugin API as subject to change. Check a new
  Buzz release before updating the host.
- Pending proposals live in memory: a Buzz restart drops them, and the asker asks again.
- An agent's wake list cannot be wider than the community: the community admits by invite.

## License

Apache-2.0. See `LICENSE` and `NOTICE`.
