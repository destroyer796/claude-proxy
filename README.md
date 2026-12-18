# claude-proxy

A local [Messages API](https://docs.claude.com/en/api/messages) that runs on your Claude subscription. It hands each request to [Claude Code](https://claude.com/claude-code) (`claude -p`), so any Anthropic SDK or tool can use your Claude login by pointing at `http://127.0.0.1:8789`. You don't need an API key.

It also comes with **claude-chat**, a small coding agent for the terminal that talks to the proxy.

- Tools work as real tool calls: Claude asks for one, your code runs it, and you send back the `tool_result` as usual.
- Streaming, extended thinking, `output_config.effort`, JSON schema output, images and documents, `tool_choice`, and the `web_search` / `web_fetch` server tools.
- A follow-up request goes to the same Claude Code process, so multi-turn conversations keep their native history.
- More than one Claude account if you want: new conversations go to the account with the most room left, or use them in order. You can also cap how much of an account the proxy may use.

## Install

You need Ruby 3.2 or newer, Bundler, git, and Claude Code installed and logged in (`claude auth login`).

```sh
curl -fsSL https://raw.githubusercontent.com/destroyer796/claude-proxy/main/install | bash
```

This clones the repo into `~/.local/share/claude-proxy`, installs the gems there, and links `claude-proxy` and `claude-chat` into `~/.local/bin`. Run the same command again to update.

Or from a clone:

```sh
git clone https://github.com/destroyer796/claude-proxy.git
cd claude-proxy
./install            # git pull && ./install to update
```

`./install --uninstall` removes the two commands. Your accounts and settings in `~/.config/claude-proxy` are kept.

## Use it

```sh
claude-proxy
```

Then point an SDK at it. Any API key string works unless you set a password (see [Settings](#settings)).

```python
import anthropic

client = anthropic.Anthropic(base_url="http://127.0.0.1:8789", api_key="unused")
message = client.messages.create(
    model="claude-sonnet-5-5",
    max_tokens=1024,
    messages=[{"role": "user", "content": "Hello"}],
)
print(message.content[0].text)
```

```sh
curl http://127.0.0.1:8789/v1/messages -H 'content-type: application/json' \
  -d '{"model": "claude-haiku-5-5", "max_tokens": 100, "messages": [{"role": "user", "content": "Hello"}]}'
```

`GET /health` shows the proxy's state. `POST /accounts/command` with `{"args": ["accounts", "cap", "1", "80"]}` runs any of the commands below and returns their output, and `POST /accounts/login` starts a browser login; the OpenCode plugin uses both.

## Accounts

At first the proxy uses Claude Code's own login and nothing else. To add more accounts:

```sh
claude-proxy accounts add              # log in another account in the browser
claude-proxy accounts add work         # the same, with a name
claude-proxy accounts add ci --token   # paste a token from `claude setup-token`
claude-proxy accounts                  # list them, with usage when the proxy is running
claude-proxy accounts check            # check every account's usage first
claude-proxy accounts rename 2 ci      # give one another name
claude-proxy accounts remove work
```

An account added without a name gets the next free number. A renamed account keeps its usage, its place in the order, its cap, and the conversations already on it, and if it was pinned with `use`, the pin follows it. Only commands and the `x-claude-account` header need the new name.

Each browser login gets its own Claude Code config folder under `~/.config/claude-proxy/accounts/`. Removing an account logs that folder out and deletes it. A token from `claude setup-token` stays valid until you revoke it in your Claude account settings.

`claude-proxy accounts` looks like this:

```
Strategy: most-room (the account with the most room left)
Mode: auto. New conversations go by the strategy.

▸ 1     Claude Code's own login · 5h 19% (resets 14:50), week 39% (resets Wed 17:00), as of 11:09 · 12 calls
  work  you@example.com · cap 80% · usage unknown until its first call

▸ marks the account the next new conversation goes to.
```

## Switching between accounts

| Command | What it does |
| --- | --- |
| `claude-proxy strategy most-room` | New conversations go to the account whose fuller window (5-hour or weekly) is emptiest. This is the default. |
| `claude-proxy strategy in-order` | Use the accounts in list order, moving to the next once one is full or past its cap. |
| `claude-proxy accounts order work 1` | Put these accounts first, in this order. |
| `claude-proxy accounts cap 1 80` | Send no new conversations to account 1 once either window passes 80%, for example to keep some of your own account free. `off` clears it. |
| `claude-proxy accounts disable work` | Keep the account but send it nothing new. `enable` turns it back on. |
| `claude-proxy use work` | Send every new conversation to one account, whatever its cap. |
| `claude-proxy use auto` | Go back to the strategy. |

These settings are saved in `~/.config/claude-proxy/config.json`, and a running proxy picks up changes within a second. A single request can name its account with an `x-claude-account: work` header.

A conversation stays on the account it started on. It moves only when that account is rate limited, logged out, disabled, past its cap or removed, or when `use` pins a different account. A moved conversation continues with its history written out as text.

The proxy only learns an account's usage from Claude Code's replies, so it can't see what you use elsewhere (claude.ai, or Claude Code itself). To keep that from going stale, before it chooses an account for a new or moving conversation it first checks every account it hasn't heard from in the last 5 minutes. Each check is a one-word Haiku call (about a second, and a tiny fraction of a percent of usage). The checks run in parallel. A pinned account (`use` or `x-claude-account`) isn't checked, because there's no choice to make.

An account that hits a rate limit or fails to log in sits out until its window resets, or for an hour. When every account under its cap is sitting out, the proxy tries them anyway. Caps and disabled accounts are never overridden: when no account is left, a request gets a `429 rate_limit_error`.

## Settings

Environment variables, or `KEY=value` lines in `~/.config/claude-proxy/.env`:

| Variable | Default | |
| --- | --- | --- |
| `CLAUDE_PROXY_LISTEN_PORT` | `8789` | Port to listen on. claude-chat follows it. |
| `CLAUDE_PROXY_BIND` | `127.0.0.1` | Address to listen on. Anything other than localhost needs a password. |
| `CLAUDE_PROXY_PASSWORD` | none | Callers must send it as `x-api-key` or `Authorization: Bearer`. |
| `CLAUDE_PROXY_SESSION_TTL` | `900` | Seconds an idle conversation keeps its Claude Code process. |
| `CLAUDE_PROXY_MAX_SESSIONS` | `16` | Claude Code processes kept at once. |
| `CLAUDE_PROXY_USAGE_MAX_AGE` | `300` | Seconds an account's usage counts as current. Before choosing an account, older numbers are checked again with a one-word Haiku call. `0` turns this off. |
| `CLAUDE_PROXY_THREADS` | `64` | Web server threads. |
| `CLAUDE_PROXY_HOME` | `~/.config/claude-proxy` | Where accounts and settings live. |

## OpenCode status line

`opencode/` is a plugin for [OpenCode](https://opencode.ai)'s terminal UI. It adds a line under the prompt with the account in use and how full its windows are, plus the other accounts:

```
claude 2 5h 9% week 17% · 1 5h 94%
```

Numbers turn yellow at 70% and red at 90%. The account shown is the pinned one if there is one, otherwise the one the latest call went to, which is where a running conversation stays.

`/proxy` (also in the command palette) opens a menu with every account's usage:

- Pick an account to pin it, or `auto` to go back to the strategy.
- `ctrl+e` on an account renames it, sets its cap, disables or enables it, moves it up or down, or removes it.
- **Add an account…** logs one in in the browser (the login runs on the proxy; when the proxy is on the same machine your browser opens on its own, and otherwise you open the link and paste back the code the page shows), takes a token from `claude setup-token`, or adds Claude Code's own login back.
- **Strategy…** switches between most-room and in-order, and `ctrl+r` or **Check usage now** checks every account's usage right away.

Every command also works typed out, the same as in a terminal: `/proxy accounts cap 1 80`, `/proxy use auto`, `/proxy strategy in-order`, `/proxy help`. The `accounts` can be left out (`/proxy rename 2 work`). None of this sends anything to the model.

To turn it on, add the folder to `~/.config/opencode/cli.json`:

```json
{
  "plugins": ["/home/you/.local/share/claude-proxy/opencode"]
}
```

Write out your home folder, and use the path of your clone if you didn't use the install script. If the proxy isn't on the default address, or has a password, use the object form: `{ "package": "…/opencode", "options": { "url": "http://127.0.0.1:8789", "password": "…", "interval": 5 } }`. `interval` is how often the line refreshes, in seconds.

## What's different from the real API

- `temperature`, `top_p`, `top_k` and `stop_sequences` are ignored.
- `tool_choice` is asked for in the system prompt, not enforced.
- Models that think on their own still do with thinking off. The thinking blocks are hidden but count toward `max_tokens`.
- Claude Code adds its own environment note, and your account's organization instructions, to every conversation.
- Usage is billed to your Claude plan's limits, not per token.

## claude-chat

```sh
claude-chat              # start in the current directory
claude-chat -m opus      # pick a model
claude-chat -c           # continue the last conversation here
claude-chat -p "prompt"  # one prompt, print the answer, exit
```

Claude reads, searches and edits files and runs commands, and asks before it changes anything. Type `/help` inside for the commands.

## A note on terms

claude-proxy only runs the official Claude Code CLI on logins you own. Your use is still covered by [Anthropic's terms](https://www.anthropic.com/legal) for your plan, including its usage limits, so check that what you do with it fits them.

## License

MIT
