# claude-proxy

A local [Messages API](https://docs.claude.com/en/api/messages) that runs on your Claude subscription. It hands each request to [Claude Code](https://claude.com/claude-code) (`claude -p`), so any Anthropic SDK or tool can use your Claude login by pointing at `http://127.0.0.1:8789`. You don't need an API key.

It also comes with **claude-chat**, a small coding agent for the terminal that talks to the proxy.

- Tools work as real tool calls: Claude asks for one, your code runs it, and you send back the `tool_result` as usual.
- Streaming, extended thinking, `output_config.effort`, JSON schema output, images and documents, `tool_choice`, `stop_sequences`, and the `web_search` / `web_fetch` server tools.
- `GET /v1/models` and `POST /v1/messages/count_tokens` (an estimate) too, for clients that check them first.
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

To use it from Claude Code, see [Claude Code](#claude-code).

`GET /health` shows the proxy's state. `POST /accounts/command` with `{"args": ["accounts", "cap", "1", "80"]}` runs any of the commands below and returns their output, and `POST /accounts/login` starts a browser login; the [Claude Code plugin](#proxy-in-claude-code) uses both.

## Accounts

At first the proxy uses Claude Code's own login and nothing else. To add more accounts:

```sh
claude-proxy accounts add              # log in another account in the browser
claude-proxy accounts add work         # the same, with a name
claude-proxy accounts add ci --token   # paste a token from `claude setup-token`
claude-proxy accounts                  # list them, with usage when the proxy is running
claude-proxy accounts check            # check every account's usage first
claude-proxy accounts rename 2 ci      # give one another name
claude-proxy accounts token ci         # paste a new token for a token account
claude-proxy accounts remove work
```

An account added without a name gets the next free number. A renamed account keeps its usage, its place in the order, its cap, and the conversations already on it, and if it was pinned with `use`, the pin follows it. Only commands and the `x-claude-account` header need the new name.

`accounts token NAME` swaps a token account's token, for example when the old one was revoked or expired, and keeps everything else: its name, place, cap, pin, call count and last usage. The proxy forgets the old token's errors, checks the account's usage again before it next chooses an account, and starts conversations that were on the old token again on the new one, with their history as text.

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

A conversation stays on the account it started on. It moves only when that account is rate limited, logged out, disabled, past its cap or removed, when its plan doesn't have the model or feature the request asks for, or when `use` pins a different account. A moved conversation continues with its history written out as text.

The proxy only learns an account's usage from Claude Code's replies, so it can't see what you use elsewhere (claude.ai, or Claude Code itself). To keep that from going stale, before it chooses an account for a new or moving conversation it first checks every account it hasn't heard from in the last 5 minutes. Each check is a one-word Haiku call (about a second, and a tiny fraction of a percent of usage). The checks run in parallel. A pinned account (`use` or `x-claude-account`) isn't checked, because there's no choice to make. Claude Code on the proxy (see [Claude Code](#claude-code)) doesn't wait for the checks: it chooses on the usage the proxy already knows while they run, since each of its replies brings the account's usage back and a request an account turns away as full moves to another one before any reply is sent.

An account that hits a rate limit or fails to log in sits out until its window resets, or for an hour. When every account under its cap is sitting out, the proxy tries them anyway. Caps and disabled accounts are never overridden: when no account is left, a request gets a `429 rate_limit_error`.

An account whose plan turns a request away because of what it asks for (a model it can't use, long context or fast mode) doesn't sit out. The request goes to the next account, and for 6 hours requests that need the same thing go to the other accounts first, while everything else still uses that account. If every account turns it away, the request gets the API's error. With an account pinned, the error comes back as it is. `GET /health` lists what each account turned away (`turned_away`).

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
| `CLAUDE_PROXY_TURN_TIMEOUT` | `600` | Seconds to wait for Claude Code (or, for `claude-proxy claude`, the API) to send anything before giving up with a `504`. Raise it for long thinking. |
| `CLAUDE_PROXY_MODELS` | the current models | Comma-separated model IDs that `GET /v1/models` lists. Any model Claude Code takes works whether it's listed or not. |
| `CLAUDE_PROXY_THREADS` | `64` | Web server threads. |
| `CLAUDE_PROXY_TUNNEL_PORT` | the port + 1 (`8790`) | Port of the HTTPS proxy that `claude-proxy claude` uses. |
| `CLAUDE_PROXY_OUTBOUND_PROXY` | none | An HTTP proxy (`http://machine:8791`) that connections to Anthropic go through. See [Several devices](#several-devices). |
| `CLAUDE_PROXY_URL` | this device's proxy | A proxy on another machine for `claude-proxy claude`, `accounts`, `use` and `strategy`, and claude-chat. |
| `CLAUDE_PROXY_FALLBACK` | `on` | While the machine either of those names is down: `on` carries on without it, `off` stops with an error. |
| `CLAUDE_PROXY_HOME` | `~/.config/claude-proxy` | Where accounts and settings live. |

## Claude Code

Claude Code can use the proxy too, so its conversations go to whichever account has room:

```sh
claude-proxy claude                    # Claude Code on the proxy; other arguments go to claude
claude-proxy claude --account work     # pin this session to one account
```

This runs `claude` with the proxy as its HTTPS proxy (`HTTPS_PROXY`, on port 8790 unless you set `CLAUDE_PROXY_TUNNEL_PORT`). Claude Code still talks to api.anthropic.com as far as it can tell, so it keeps its own login, which loads your claude.ai connectors, and Remote Control works. The proxy answers for api.anthropic.com with a certificate from its own CA, which the command has Claude Code trust (`NODE_EXTRA_CA_CERTS`, added to yours if you set one). That CA is made the first time, in `~/.config/claude-proxy/ca.pem`, and can only sign for api.anthropic.com. Its key, `ca.key`, never leaves that folder. Nothing else on your machine trusts the CA.

Of Claude Code's requests, the proxy takes only the Messages API calls. It picks the account, puts that account's login on the request, and sends it on to the API unchanged, then passes the reply back as it arrives. Everything else (Remote Control, your organization's settings, usage, connectors) goes on to Anthropic exactly as Claude Code sent it, on Claude Code's own login, and other hosts are only tunnelled. So Claude Code works as it does on its own:

- Remote Control (`claude-proxy claude --rc`, `/remote-control`, or `claude-proxy claude remote-control`) connects as usual, and the sessions you drive from your phone or claude.ai use the accounts like any other. Remote Control always registers with Claude Code's own login, so sessions show up in that account's Claude app and claude.ai, whichever account answers and even with `--account`. With `remoteControlAtStartup` on in your Claude Code settings (`/config`), every `claude-proxy claude` session connects by itself.
- Auto mode gets the server-side safety review (`/status` shows **Auto mode server: Enabled**).
- Your organization's policy and server-managed settings are fetched and apply, as without the proxy.
- Prompt caching, tool search, subagents, `/compact` and Esc all work, at Claude Code's usual speed. The proxy keeps its connections to the API open between calls, so a call doesn't wait for a new TLS handshake.
- Claude Code's rate limit warnings show the usage of the account that answered. `/usage` still shows your own login's usage, since it asks Anthropic about your account. `claude-proxy accounts` or `/proxy` shows every account's usage.

A conversation (Claude Code's session) stays on its account, like other conversations, so its prompt cache stays warm. The proxy keeps which account each session is on in `~/.config/claude-proxy/claude-code-sessions.json` for 6 hours, so a session keeps its account when the proxy restarts, and when the account is renamed. A request turned away because the account is full or logged out moves to another account before any reply is sent.

Claude Code offers the models and features of its own login's plan, such as Opus, 1M context and fast mode, whichever account answers. When the account a request goes to doesn't have one of them, the request moves to an account that does (see [Switching between accounts](#switching-between-accounts)). The session then stays on that account.

Only Claude Code may use `/claude-code` and the HTTPS proxy's Messages API. Other clients get a `403` and should use `/v1/messages`. Accounts added with `--token` work everywhere. A browser login, or Claude Code's own login, is read from that login's `.credentials.json`. Claude Code keeps that file on Linux and Windows, but on macOS it stores logins in the Keychain, so use `--token` accounts there.

Commands Claude runs inherit `HTTPS_PROXY`, so their connections go through the proxy too. Connections to other hosts pass through untouched, but a program that calls api.anthropic.com itself and doesn't read `NODE_EXTRA_CA_CERTS` (curl, Python) will reject the proxy's certificate. Unset `HTTPS_PROXY` for such a command, or give it the CA.

The HTTPS proxy takes the proxy's password as the proxy password (`http://auto:PASSWORD@127.0.0.1:8790`), and the account as the user name (`auto` lets the strategy choose). `claude-proxy claude` fills both in. When the proxy is on another machine, set `CLAUDE_PROXY_URL` to it (see [Several devices](#several-devices)). The command fetches the proxy's CA certificate from its `/ca.pem`.

Instead of `claude-proxy claude`, you can point `ANTHROPIC_BASE_URL` at the proxy's `/claude-code` path, with the password, if there is one, in `ANTHROPIC_CUSTOM_HEADERS` as `x-api-key: …`. Don't set `ANTHROPIC_AUTH_TOKEN`: it would replace Claude Code's own login. The calls are handled the same way, but Claude Code then knows it isn't talking to api.anthropic.com, so it turns Remote Control off. It also doesn't fetch your organization's policy or server-managed settings (`/status` says `not fetched`). Admins can block that kind of gateway with [`allowedProviders`](https://code.claude.com/docs/en/settings-reference#allowedproviders).

Claude Code also sends a one-token "quota" request without its usual identification, and the API turns that away with a `429` whatever the proxy does. The proxy passes it back without counting it against the account.

To use Claude Code through a Claude Code process like other callers instead, point `ANTHROPIC_BASE_URL` at the proxy's root and set `CLAUDE_CODE_GATEWAY_HINT_HEADERS=1`, so side requests (titles, suggestions, `/compact`) don't take over the conversation's process. Auto mode then falls back to Claude Code's own safety check, which Claude Code says stops working on February 16, 2027.

## /proxy in Claude Code

`claude-code/` is a plugin that adds `/proxy` to Claude Code. `/proxy` on its own opens a pane with every account's usage, a bar for each limit like the ones in `/usage` (yellow from 70%, red from 90%):

- Press an account (or its number) to pin it, or `auto` (`a`) to go back to the strategy.
- **Manage** on an account pins or unpins it, renames it, replaces its token (token accounts), sets its cap, disables or enables it, moves it up or down, or removes it (after asking).
- **Add an account** (`n`) logs one in in the browser (it opens on its own when the proxy is on this machine; otherwise open the link and paste back the code the page shows), takes a token from `claude setup-token`, or adds Claude Code's own login back.
- **Check usage now** (`c`) checks every account right away, and **Strategy** switches between most-room and in-order. `Esc` closes the pane.

Every command also works typed out: `/proxy accounts cap 1 80`, `/proxy use auto`, `/proxy rename 2 work`, `/proxy help`. The output is shown to you, and none of it goes to the model.

It finds the proxy the session runs on (`claude-proxy claude` sets it), or else `CLAUDE_PROXY_URL`, or else `http://127.0.0.1:8789`, with the password from the session's headers, `CLAUDE_PROXY_PASSWORD`, or `~/.config/claude-proxy/.env`.

To install it from the clone, so `git pull` updates it:

```sh
claude plugin marketplace add ~/.local/share/claude-proxy
claude plugin install proxy-accounts@claude-proxy
```

Or from GitHub, at a Claude Code prompt: `/plugin install proxy-accounts --marketplace destroyer796/claude-proxy`.

## What's different from the real API

- `temperature`, `top_p` and `top_k` are ignored.
- `stop_sequences` are applied by the proxy: the text ends before the first one, with `stop_reason: "stop_sequence"`. Claude has written on by then, so the conversation's Claude Code process is closed and the next request starts a new one, with the history as text. When streaming, the last few characters of each text block arrive a little late, until they can't be the start of a stop sequence.
- `count_tokens` is an estimate (about 3.5 characters a token, ~1,600 per image, ~2,000 per PDF page), because the proxy sends the API nothing but Claude Code's own requests. The response has an `x-claude-proxy-estimate: true` header.
- `GET /v1/models` lists `CLAUDE_PROXY_MODELS`, with a placeholder `created_at`.
- `tool_choice` is asked for in the system prompt, not enforced.
- Models that think on their own still do with thinking off. The thinking blocks are hidden but count toward `max_tokens`.
- Claude Code adds its own environment note, and your account's organization instructions, to every conversation. It runs in the working directory your system prompt or first message names (`Working directory: /path`, as claude-chat and Claude Code write it), so that note matches yours.
- Tools with `defer_loading` stay hidden until a `tool_reference` in a tool result loads them, as in the API.
- Text sent alongside tool results reaches Claude as a message of its own in the same turn, not as part of a tool's output.
- Responses carry the `anthropic-ratelimit-unified-*` headers of the account that answered, as Claude Code last reported them.
- Usage is billed to your Claude plan's limits, not per token.

## Several devices

If you use claude-proxy on more than one of your devices, a Linux machine that's usually on can give them all the same IP address. The devices reach it over [Tailscale](https://tailscale.com), and there are two ways to use it:

| | Route | Shared proxy |
| --- | --- | --- |
| The proxy runs | on each device | on the machine |
| Accounts, caps and pins | set on each device | set once |
| Choosing an account | devices don't see each other's use until they next check it | one proxy sees every call |
| The machine sees | encrypted traffic only | your prompts and replies, and it holds your accounts |
| While the machine is down | open sessions carry on, from the device's own address | sessions stop; new ones start on the device's own proxy, if one is running |

`server-setup` sets the machine up, and prints the lines to add to `~/.config/claude-proxy/.env` on each device. Run it there, from a clone or with:

```sh
curl -fsSL https://raw.githubusercontent.com/destroyer796/claude-proxy/main/server-setup | bash -s route    # or: shared
```

It needs systemd and sudo, and installs Tailscale if it's missing. `server-setup remove` undoes it.

### Route

```sh
CLAUDE_PROXY_OUTBOUND_PROXY=http://machine:8791
```

Restart the device's proxy after adding this. Every connection the proxy makes to Anthropic (`anthropic.com`, `claude.ai`, `claude.com`) then goes through the machine: calls, usage checks, account logins, and what `claude-proxy claude` sends. Other hosts, such as the ones `git` and `npm` use, are still reached directly. On the machine, tinyproxy listens on localhost, Tailscale passes your tailnet on to it, and it only connects to Anthropic. Any HTTP proxy that takes `CONNECT` works in its place, with `user:password@` in the address if it needs a login.

When the machine can't be reached, the proxy connects directly and looks for it every 15 seconds. If it disappears while in use, the first call after that takes about 10 seconds longer. With `CLAUDE_PROXY_FALLBACK=off`, calls fail until it's back, so none leave from another address. `claude-proxy accounts` and `GET /health` say which is happening, and the proxy logs each change.

### Shared proxy

```sh
CLAUDE_PROXY_URL=http://machine:8789
CLAUDE_PROXY_PASSWORD=...
```

`claude-proxy claude` then uses the proxy on the machine, and so do `accounts`, `use` and `strategy`: `claude-proxy accounts add` gives you a link to open, and asks for the code its page shows. Claude Code itself still runs on your device, with its files, commands and history. Connections its commands make over HTTPS, such as `git` and `npm`, go through the machine too.

If the machine doesn't answer, `claude-proxy claude` says so and uses the proxy on your device, which has its own accounts. That happens only when a session starts. If the machine goes down during one, leave it and run `claude-proxy claude --continue`. `claude-proxy --local ...` uses your device's proxy for one command. The password in `.env` applies to your device's proxy as well, once it restarts.

Anyone who can reach the machine and has the password can use and change your accounts, so keep both to yourself.

## claude-chat

```sh
claude-chat              # start in the current directory
claude-chat -m opus      # pick a model
claude-chat -c           # continue the last conversation here
claude-chat -p "prompt"  # one prompt, print the answer, exit
```

Claude reads, searches and edits files and runs commands, and asks before it changes anything. Type `/help` inside for the commands.

## A note on terms

claude-proxy only runs the official Claude Code CLI on logins you own, or, at `/claude-code` and its HTTPS proxy, passes on requests the official Claude Code CLI makes, with one of those logins. Your use is still covered by [Anthropic's terms](https://www.anthropic.com/legal) for your plan, including its usage limits, so check that what you do with it fits them.

## License

MIT
