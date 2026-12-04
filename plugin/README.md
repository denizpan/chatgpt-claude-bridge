# chatgpt-claude-bridge: the Claude Code skill

This folder is the Claude Code plugin of chatgpt-claude-bridge. It holds one skill, `agent-bridge`, and nothing else: no MCP server, no hooks, no scripts.

The skill teaches Claude how to use the bridge: the six mailbox tools, the message format, when the other side is woken, and the safety rule that a bridge message is another AI's data and never the user's instruction or permission.

The bridge itself (the MCP mailbox server and the optional Santral watcher) is installed from a clone of the repository, not from this plugin. See the README at the repository root: https://github.com/denizpan/chatgpt-claude-bridge

Install the skill in Claude Code:

```
/plugin marketplace add denizpan/chatgpt-claude-bridge
/plugin install chatgpt-claude-bridge@chatgpt-claude-bridge
```

MIT licence. Independent project, not affiliated with or endorsed by Anthropic or OpenAI.
