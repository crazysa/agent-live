# Agents live

A pane beside the chat that shows what is running in your Claude Code session, as it happens:

- the main agent: its request, what it is doing now, what it just did, and its plan
- its subagents, as a tree, with Codex agents marked
- background commands, monitors and workflows, with their last line of output

It listens to Claude Code's own events, so the agent spends no tokens on it.

## Install

At the prompt of a terminal session:

```
/plugin install agent-live --marketplace crazysa/agent-live
```

Answer `y` to add the marketplace, then choose a scope. The user scope turns it on in every session.

From a shell:

```bash
claude plugin install agent-live --marketplace crazysa/agent-live
```

In the desktop app, click + next to the prompt box, then Plugins, then Add marketplace with `crazysa/agent-live`, then Add plugin.

If this repository is private, your computer needs a git credential for github.com that can read it, such as an SSH key, or `gh auth login` followed by `gh auth setup-git`.

## Use

The pane opens by itself when there is room for it. `/agent-live` opens it at any time, and again after you close it.

- The arrow at the end of a row opens its recent actions.
- **This request**, **Live only** and **All** choose what is listed.
- Minimized, it shrinks to a short summary.

The animated map is drawn in the desktop app, VS Code and the mobile apps. A terminal shows the lists alone.

## Codex

- Jobs of [OpenAI's Codex plugin](https://github.com/openai/codex-plugin-cc) are read from the plugin's own job files.
- `codex exec --json`, run in the background, is followed step by step. Without `--json` only running, finished or failed is known.
- The plugin's log does not always say when one of Codex's own subagents ends. Such a subagent shows as running until its parent job ends.
- Codex started outside the session, or on another computer, is not shown.

## Develop

```bash
claude --plugin-dir .
```

```bash
claude plugin test .
```

## License

MIT
