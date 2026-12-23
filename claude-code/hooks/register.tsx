// /proxy for Claude Code, as in the OpenCode plugin: on its own it opens a
// pane with every claude-proxy account and its usage, to pin one, go back to
// auto, change the strategy, check usage, and add, rename, cap, disable,
// reorder or remove accounts; typed out (`/proxy accounts cap 1 80`, or
// `/proxy cap 1 80`) it runs that `claude-proxy` command on the proxy. None of
// it asks the model anything, and the model never sees its output.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Account, Health, Note, View } from '../types'

type $ = EngineInterface
type Login = { id: string; name: string; status: string; message?: string; browser_url?: string; url?: string }

const PANE = 'claude-proxy'
const COMMANDS = ['accounts', 'use', 'strategy', 'help']
const ACCOUNT_COMMANDS = ['list', 'check', 'add', 'rename', 'mv', 'token', 'remove', 'rm', 'enable', 'disable', 'cap', 'order']
const WINDOW_NAMES: Record<string, string> = { five_hour: '5h', seven_day: 'week' }
const STRATEGIES: Record<string, string> = {
  'most-room': 'the account with the most room left',
  'in-order': 'the first account with room',
}
const CLAUDE_CODE_PATH = '/claude-code'

const health = atom({ plugin: 'proxy-accounts', key: 'health' } as const, null, { shape: 'health-1' })
const offline = atom({ plugin: 'proxy-accounts', key: 'offline' } as const, null, { shape: 'offline-1' })
const view = atom({ plugin: 'proxy-accounts', key: 'view' } as const, { kind: 'menu' }, { shape: 'view-1' })
const note = atom({ plugin: 'proxy-accounts', key: 'note' } as const, null, { shape: 'note-1' })

// ---------------------------------------------------------------------------
// Where the proxy is, and its password. A session started by `claude-proxy
// claude` has the address in CLAUDE_PROXY_URL (or, set by hand, in
// ANTHROPIC_BASE_URL); otherwise both come from the proxy's own settings, as
// the `claude-proxy` command reads them.

type Endpoint = { url: string; password?: string }
let endpoint: Promise<Endpoint> | undefined

function dotenv(text: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const line of text.split('\n')) {
    const m = /^\s*(?:export\s+)?([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line)
    if (m) out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, '$2')
  }
  return out
}

async function findEndpoint($: $): Promise<Endpoint> {
  const [base, headers, proxyUrl, port, password, home, xdg, proxyHome] = await Promise.all([
    $.env.get('ANTHROPIC_BASE_URL'),
    $.env.get('ANTHROPIC_CUSTOM_HEADERS'),
    $.env.get('CLAUDE_PROXY_URL'),
    $.env.get('CLAUDE_PROXY_LISTEN_PORT'),
    $.env.get('CLAUDE_PROXY_PASSWORD'),
    $.env.get('HOME'),
    $.env.get('XDG_CONFIG_HOME'),
    $.env.get('CLAUDE_PROXY_HOME'),
  ])
  const dir = proxyHome || `${xdg || `${home}/.config`}/claude-proxy`
  const settings = await $.fs.read(`${dir}/.env`).then(dotenv, () => ({}) as Record<string, string>)

  const trimmed = (base ?? '').replace(/\/+$/, '')
  const url = trimmed.endsWith(CLAUDE_CODE_PATH)
    ? trimmed.slice(0, -CLAUDE_CODE_PATH.length)
    : (proxyUrl || `http://127.0.0.1:${port || settings.CLAUDE_PROXY_LISTEN_PORT || 8789}`).replace(/\/+$/, '')
  const fromHeaders = /^\s*x-api-key:\s*(.+?)\s*$/im.exec(headers ?? '')?.[1]
  return { url, password: fromHeaders || password || settings.CLAUDE_PROXY_PASSWORD || undefined }
}

async function call<T>($: $, path: string, method = 'GET', body?: object): Promise<T> {
  endpoint ??= findEndpoint($)
  const { url, password } = await endpoint
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (password) headers['x-api-key'] = password
  let res
  try {
    res = await $.http.fetch(url + path, {
      method,
      headers,
      body: body && JSON.stringify(body),
      timeoutMs: method === 'GET' ? 5_000 : 120_000,
    })
  } catch (e) {
    throw new Error(`Can't reach claude-proxy on ${url}: ${(e as Error).message}`)
  }
  let data: any
  try {
    data = JSON.parse(res.text)
  } catch {
    throw new Error(`claude-proxy on ${url} answered HTTP ${res.status}`)
  }
  if (!res.ok) throw new Error(data?.error?.message ?? `HTTP ${res.status}`)
  return data as T
}

async function request($: $, path: string, body?: object): Promise<Health> {
  const data = await call<Health>($, path, body ? 'POST' : 'GET', body)
  if (!Array.isArray(data.accounts)) throw new Error("the proxy didn't list its accounts (wrong password?)")
  return data
}

async function refresh($: $): Promise<Health | null> {
  try {
    const h = await request($, '/health')
    await update($, health, () => h)
    await update($, offline, () => null)
    return h
  } catch (e) {
    await update($, offline, () => (e as Error).message)
    return null
  }
}

// The CLI's own words, with its commands written as /proxy ones.
const asSlash = (text: string) =>
  text
    // `claude-proxy claude` starts Claude Code itself: a terminal's command.
    .replace(/^[ \t]*claude-proxy claude\b.*\n(?:[ \t]{20,}\S.*\n)?/m, '')
    .split('\n')
    .filter(line => !/^\s*claude-proxy\s{2,}run the proxy/.test(line))
    .map(line =>
      line
        .replace(/^(\s+)claude-proxy (.*?)(\s{2,})/, '$1/proxy $2$3      ')
        .replace(/^(\s+)claude-proxy /, '$1/proxy ')
        .replace(/`claude-proxy /g, '`/proxy '),
    )
    .join('\n')

// Runs a `claude-proxy` command on the proxy, the same as in a terminal.
async function run($: $, args: string[], input?: string): Promise<string> {
  const result = await call<Health & { output: string }>($, '/accounts/command', 'POST', { args, input })
  const { output, ...h } = result
  await update($, health, () => h)
  return asSlash(output)
}

// ---------------------------------------------------------------------------
// Words for an account's usage.

const percent = (used: number) => `${Math.round(used * 100)}%`

function windows(a: Account, now: number) {
  return Object.entries(a.windows ?? {}).map(([name, w]) => ({
    name: WINDOW_NAMES[name] ?? name,
    // A window past its reset counts as empty, as in the proxy.
    used: w.resets_at * 1000 > now ? w.utilization : 0,
    resets: w.resets_at * 1000,
  }))
}

function until(ms: number, now: number) {
  const minutes = Math.max(0, Math.round((ms - now) / 60_000))
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ${minutes % 60}m`
  return `${Math.floor(hours / 24)}d ${hours % 24}h`
}

const tone = (used: number) => (used >= 0.9 ? 'error' : used >= 0.7 ? 'warning' : undefined)

// A bar drawn in characters, to an eighth of a cell, as /usage draws its own.
// Any use at all shows.
const EIGHTHS = ['', '▏', '▎', '▍', '▌', '▋', '▊', '▉']
function blocks(used: number, columns: number) {
  const eighths = Math.max(used > 0 ? 1 : 0, Math.round(Math.min(1, used) * columns * 8))
  return ('█'.repeat(Math.floor(eighths / 8)) + EIGHTHS[eighths % 8]!).padEnd(columns)
}

// ---------------------------------------------------------------------------

let poller: { cancel: () => void } | undefined
let watcher: { cancel: () => void } | undefined
let typedName = ''

async function say($: $, text: string, isError = false) {
  await update($, note, () => ({ text, isError }) as Note)
}
async function go($: $, next: View) {
  await update($, view, () => next)
}

// Runs an action from the pane: its words go on the note line, and the
// pane goes back to the menu unless the action moved it on.
function act($: $, work: () => Promise<string | undefined | void>, back = true) {
  return async () => {
    try {
      const said = await work()
      if (back) await go($, { kind: 'menu' })
      if (said) await say($, said)
    } catch (e) {
      await say($, (e as Error).message, true)
    }
  }
}

async function open($: $, start: View = { kind: 'menu' }) {
  await update($, note, () => null)
  await go($, start)
  const h = await refresh($)
  poller?.cancel()
  poller = $.clock.every(5_000, () => void refresh($))
  // Three rows an account: its name, and a bar for each window.
  const rows = Math.max(18, 5 + 3 * (h?.accounts.length ?? 0))
  await $.ui.open({ id: PANE, title: 'Claude proxy', focus: true, closeOnEscape: true, rows })
}

async function close($: $) {
  await $.ui.close({ id: PANE })
}

// A browser login runs on the proxy. Its link is opened here when the proxy
// is on this machine; the other link works anywhere and shows a code to
// paste back.
async function login($: $, name?: string) {
  const started = await call<Login>($, '/accounts/login', 'POST', { name })
  const { url } = await (endpoint ??= findEndpoint($))
  const isLocal = ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname)
  let opened = false
  if (isLocal && started.browser_url) {
    const { sysname } = await $.session.machine()
    const argv = sysname === 'Darwin' ? ['open', started.browser_url] : ['xdg-open', started.browser_url]
    opened = await $.process.run(argv, { timeoutMs: 10_000 }).then(r => r.exitCode === 0, () => false)
  }
  await go($, {
    kind: 'login',
    id: started.id,
    name: started.name,
    link: started.url ?? started.browser_url ?? '',
    opened,
    checking: false,
  })
  watcher?.cancel()
  watcher = $.clock.every(1_000, async () => {
    let now: Login
    try {
      now = await call<Login>($, `/accounts/login/${started.id}`)
    } catch {
      return
    }
    if (now.status === 'waiting') return
    watcher?.cancel()
    watcher = undefined
    await go($, { kind: 'menu' })
    await say($, now.message ?? (now.status === 'done' ? `Added account ${started.name}` : 'Nothing was added.'), now.status !== 'done' && now.status !== 'cancelled')
    await refresh($)
  })
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'proxy',
      description: "claude-proxy's accounts: usage, switch, add, rename, cap, remove (/proxy help for commands)",
    })
    return next(e)
  })

  on('ui.close', async ($, e, next) => {
    if (e.id === PANE) {
      poller?.cancel()
      poller = undefined
    }
    return next(e)
  })

  on('command.run', { command: 'proxy' }, async ($, e) => {
    const shown = (text: string) => ({ text, isTextDisplayOnly: true }) as const
    const args = [...e.args.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(m => m[1] ?? m[2] ?? m[3] ?? '')
    if (args.length === 0) {
      await open($)
      return shown('Opened the claude-proxy pane (Esc closes it).')
    }
    if (ACCOUNT_COMMANDS.includes(args[0]!)) args.unshift('accounts')
    if (!COMMANDS.includes(args[0]!)) return shown(`There's no command ${args[0]}. /proxy help lists them.`)

    const [command, sub, ...rest] = args
    const named = rest.filter(a => !a.startsWith('-'))
    try {
      // The steps that need answers from you happen in the pane.
      if (command === 'accounts' && sub === 'add' && rest.includes('--token') && !named[1]) {
        await open($, { kind: 'token', name: named[0] })
        return shown('Paste the token in the claude-proxy pane.')
      }
      if (command === 'accounts' && sub === 'add' && rest.includes('--token')) {
        return shown(await run($, ['accounts', 'add', ...named.slice(0, 1), '--token'], named[1] + '\n'))
      }
      if (command === 'accounts' && sub === 'add' && !rest.includes('--claude-code')) {
        await open($)
        await login($, named[0])
        return shown('Log in from the claude-proxy pane.')
      }
      // A token goes to the proxy as input, never as an argument.
      if (command === 'accounts' && sub === 'token' && named[0] && !named[1]) {
        await open($, { kind: 'retoken', name: named[0] })
        return shown(`Paste account ${named[0]}'s new token in the claude-proxy pane.`)
      }
      if (command === 'accounts' && sub === 'token' && named[0]) {
        return shown(await run($, ['accounts', 'token', named[0]], named[1] + '\n'))
      }
      if (command === 'accounts' && (sub === 'remove' || sub === 'rm') && named[0] && !rest.some(a => a === '--yes' || a === '-y')) {
        await open($, { kind: 'remove', name: named[0] })
        return shown(`Confirm removing account ${named[0]} in the claude-proxy pane.`)
      }
      const output = await run($, args)
      return shown(command === 'help' ? `${output}\n\n/proxy on its own opens a pane that does all of this.` : output)
    } catch (err) {
      return shown(`claude-proxy: ${(err as Error).message}`)
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Select, Link } = $.ui.resolve(e)
    const [st, down, v, n] = await Promise.all([read($, health), read($, offline), read($, view), read($, note)])
    const now = await $.clock.now()

    const noteLine = n && <Text color={n.isError ? 'error' : 'success'}>{n.text}</Text>
    const back = (
      <Button key="back" dimColor onPress={() => go($, { kind: 'menu' })}>
        Back
      </Button>
    )

    if (!st) {
      return (
        <Box flexDirection="column" gap={1}>
          <Text color="error">{down ? down : 'Asking claude-proxy…'}</Text>
          <Box flexDirection="row" gap={2}>
            <Button key="retry" hotkey="r" onPress={() => refresh($)}>
              Try again
            </Button>
            <Button key="close" dimColor onPress={() => close($)}>
              Close
            </Button>
          </Box>
        </Box>
      )
    }

    // An account's limits as /usage shows them: a bar for each window, how full
    // it is and when it resets. The bars of every account line up.
    const labels = Math.max(0, ...st.accounts.flatMap(a => windows(a, now).map(w => w.name.length)))
    const limits = (a: Account, indent = 0) => {
      if (!a.enabled) return <Text color="inactive">disabled</Text>
      const all = windows(a, now)
      // What's left beside the label, "100% used" and "resets in 23h 59m".
      const columns = Math.max(10, Math.min(40, e.props.bodyColumns - indent - labels - 29))
      return (
        <Box flexDirection="column">
          {a.limited_until && <Text color="error">unavailable for {until(Date.parse(a.limited_until), now)}</Text>}
          {all.length === 0 && !a.limited_until && <Text dimColor>usage unknown until its first call</Text>}
          {all.map(w => (
            <Box flexDirection="row" gap={1} alignItems="center">
              <Box width={labels} flexShrink={0}>
                <Text>{w.name}</Text>
              </Box>
              {e.surface === 'terminal' ? (
                <Box width={columns} flexShrink={0}>
                  <Text color={tone(w.used) ?? 'rate_limit_fill'} backgroundColor="rate_limit_empty">
                    {blocks(w.used, columns)}
                  </Text>
                </Box>
              ) : (
                <Box width={columns} height={0.3} flexShrink={0} backgroundColor="promptBorder">
                  <Box width={`${Math.round(Math.min(1, w.used) * 100)}%`} height={0.3} backgroundColor={tone(w.used) ?? 'permission'} />
                </Box>
              )}
              <Box width={9} flexShrink={0} justifyContent="flex-end">
                <Text color={tone(w.used)} tabular>
                  {percent(w.used)} used
                </Text>
              </Box>
              <Text dimColor wrap="truncate-end">
                resets in {until(w.resets, now)}
              </Text>
            </Box>
          ))}
        </Box>
      )
    }
    const find = (name: string) => st.accounts.find(a => a.name === name)

    if (v.kind === 'menu') {
      const pinned = st.account_mode !== 'auto'
      // Above the prompt the pane is short: the accounts sit closer together,
      // and scroll by themselves so the buttons under them stay in view.
      const isInline = e.props.placement === 'inline'
      const isNarrow = e.props.bodyColumns < 75
      return (
        <Box flexDirection="column" gap={isInline ? 0 : 1}>
          <Box flexDirection="column" overflowY={isInline ? 'scroll' : undefined}>
            <Text bold>Send new conversations to</Text>
            <Button
              key="use:auto"
              hotkey="a"
              autoFocus={!pinned || undefined}
              onPress={act($, async () => {
                if (!pinned) return
                await run($, ['use', 'auto'])
                return 'Back to auto: accounts are chosen by the strategy.'
              })}
            >
              {pinned ? '  ' : '● '}auto <Text dimColor>picks {STRATEGIES[st.strategy] ?? st.strategy}{pinned ? '' : ` · next: ${st.next_account ?? 'none'}`}</Text>
            </Button>
            {st.accounts.map((a, i) => {
              const tags = [a.name === st.last_account && 'in use', a.cap && `cap ${a.cap}%`, `${a.served} calls`].filter(Boolean).join(' · ')
              return (
                <Box flexDirection="column" marginTop={isInline ? 0 : 1}>
                  <Box flexDirection="row" gap={2}>
                    <Button
                      key={`use:${a.name}`}
                      hotkey={i < 9 ? String(i + 1) : undefined}
                      autoFocus={(st.account_mode === a.name) || undefined}
                      onPress={act($, async () => {
                        if (!a.enabled) return go($, { kind: 'manage', name: a.name }).then(() => undefined)
                        if (st.account_mode === a.name) return
                        await run($, ['use', a.name])
                        return `Every conversation now goes to account ${a.name}.`
                      }, a.enabled)}
                    >
                      {st.account_mode === a.name ? '● ' : '  '}
                      {a.name}
                      {!isNarrow && <Text dimColor> {a.login}</Text>}
                    </Button>
                    <Button key={`manage:${a.name}`} dimColor onPress={() => go($, { kind: 'manage', name: a.name })}>
                      Manage
                    </Button>
                    <Text dimColor wrap="truncate-end">
                      {tags}
                    </Text>
                  </Box>
                  <Box flexDirection="column" paddingLeft={4}>
                    {limits(a, 4)}
                  </Box>
                </Box>
              )
            })}
          </Box>
          <Box flexDirection="row" gap={2}>
            <Button key="add" hotkey="n" onPress={() => go($, { kind: 'add' })}>
              Add an account
            </Button>
            <Button
              key="check"
              hotkey="c"
              onPress={act($, async () => {
                await say($, "Checking every account's usage…")
                const checked = await request($, '/accounts', { check: true })
                await update($, health, () => checked)
                return 'Usage checked.'
              })}
            >
              Check usage now
            </Button>
            <Select
              key="strategy"
              label="Strategy "
              value={st.strategy}
              options={[
                { value: 'most-room', label: 'most-room' },
                { value: 'in-order', label: 'in-order' },
              ]}
              onSelect={value =>
                void act($, async () => {
                  if (value === st.strategy) return
                  return run($, ['strategy', value])
                })()
              }
            />
          </Box>
          {noteLine}
          <Text dimColor wrap={isInline ? 'truncate-end' : 'wrap'}>
            1–{Math.min(9, st.accounts.length)} pin an account · a auto · n add · c check · Esc close · /proxy help for every command
          </Text>
        </Box>
      )
    }

    if (v.kind === 'manage') {
      const a = find(v.name)
      if (!a) return <Box flexDirection="column">{back}</Box>
      const at = st.accounts.indexOf(a)
      const move = (to: number) =>
        act($, () => {
          const names = st.accounts.map(o => o.name)
          ;[names[at], names[to]] = [names[to]!, names[at]!]
          return run($, ['accounts', 'order', ...names])
        })
      return (
        <Box flexDirection="column" gap={1}>
          <Box flexDirection="column">
            <Text bold>
              Account {a.name} <Text dimColor>· {a.login}</Text>
            </Text>
            {limits(a)}
            {a.error && <Text color="error">{a.error}</Text>}
          </Box>
          <Box flexDirection="column">
            {a.enabled && st.account_mode !== a.name && (
              <Button key="pin" autoFocus onPress={act($, () => run($, ['use', a.name]))}>
                Use only this account <Text dimColor>every conversation moves to it on its next message</Text>
              </Button>
            )}
            {st.account_mode === a.name && (
              <Button key="unpin" autoFocus onPress={act($, () => run($, ['use', 'auto']))}>
                Stop using only this account <Text dimColor>back to auto</Text>
              </Button>
            )}
            <Button key="rename" onPress={() => go($, { kind: 'rename', name: a.name })}>
              Rename… <Text dimColor>it keeps its usage and conversations</Text>
            </Button>
            {a.type === 'token' && (
              <Button key="retoken" onPress={() => go($, { kind: 'retoken', name: a.name })}>
                Replace its token… <Text dimColor>keeps its name, place, cap and usage</Text>
              </Button>
            )}
            <Button key="cap" onPress={() => go($, { kind: 'cap', name: a.name })}>
              {a.cap ? `Change its cap (${a.cap}%)…` : 'Set a cap…'} <Text dimColor>no new conversations once a window passes it</Text>
            </Button>
            {a.enabled ? (
              <Button key="disable" onPress={act($, () => run($, ['accounts', 'disable', a.name]))}>
                Disable <Text dimColor>keep it, but send it nothing new</Text>
              </Button>
            ) : (
              <Button key="enable" autoFocus onPress={act($, () => run($, ['accounts', 'enable', a.name]))}>
                Enable <Text dimColor>send it conversations again</Text>
              </Button>
            )}
            {at > 0 && (
              <Button key="up" onPress={move(at - 1)}>
                Move up <Text dimColor>in-order uses the accounts top to bottom</Text>
              </Button>
            )}
            {at < st.accounts.length - 1 && (
              <Button key="down" onPress={move(at + 1)}>
                Move down <Text dimColor>in-order uses the accounts top to bottom</Text>
              </Button>
            )}
            <Button key="remove" onPress={() => go($, { kind: 'remove', name: a.name })}>
              Remove… <Text dimColor>{a.type === 'login' ? 'logs it out and deletes its login folder' : 'forgets it'}</Text>
            </Button>
          </Box>
          {noteLine}
          {back}
        </Box>
      )
    }

    if (v.kind === 'rename') {
      return (
        <Box flexDirection="column" gap={1}>
          <Text bold>Rename account {v.name}</Text>
          <Text dimColor>Letters, digits, '.', '-' or '_', at most 32.</Text>
          <Input
            key="rename"
            label="New name "
            value={v.name}
            submitLabel="rename"
            autoFocus
            onSubmit={value => {
              const renamed = value.trim()
              if (!renamed || renamed === v.name) return void go($, { kind: 'menu' })
              void act($, () => run($, ['accounts', 'rename', v.name, renamed]))()
            }}
          />
          {noteLine}
          {back}
        </Box>
      )
    }

    if (v.kind === 'retoken') {
      return (
        <Box flexDirection="column" gap={1}>
          <Text bold>New token for account {v.name}</Text>
          <Text dimColor>
            Paste what `claude setup-token` printed. It shows as you paste it. The account keeps its name, place, cap and
            usage; conversations on the old token start again on the new one.
          </Text>
          <Input
            key="retoken"
            label="Token "
            placeholder="sk-ant-oat01-…"
            submitLabel="replace"
            autoFocus
            onSubmit={value => {
              if (!value.trim()) return
              void act($, () => run($, ['accounts', 'token', v.name], value.trim() + '\n'))()
            }}
          />
          {noteLine}
          {back}
        </Box>
      )
    }

    if (v.kind === 'cap') {
      const a = find(v.name)
      return (
        <Box flexDirection="column" gap={1}>
          <Text bold>Cap for account {v.name}</Text>
          <Text dimColor>A whole percent from 1 to 100, or off. Past it in either window, the account gets no new conversations.</Text>
          <Input
            key="cap"
            label="Cap "
            value={a?.cap ? String(a.cap) : ''}
            placeholder="80"
            submitLabel="set"
            autoFocus
            onSubmit={value => void act($, () => run($, ['accounts', 'cap', v.name, value.trim() || 'off']))()}
          />
          {noteLine}
          {back}
        </Box>
      )
    }

    if (v.kind === 'remove') {
      const a = find(v.name)
      const why =
        a?.type === 'login'
          ? "This logs it out and deletes its login folder. You'd have to log in again to add it back."
          : a?.type === 'token'
            ? 'The proxy forgets its token. The token stays valid until you revoke it in your Claude account settings.'
            : 'The proxy stops using it.'
      return (
        <Box flexDirection="column" gap={1}>
          <Text bold>Remove account {v.name}?</Text>
          <Text>{why}</Text>
          <Box flexDirection="row" gap={2}>
            <Button key="keep" autoFocus onPress={() => go($, { kind: 'menu' })}>
              Keep it
            </Button>
            <Button key="confirm-remove" variant="primary" onPress={act($, () => run($, ['accounts', 'remove', v.name, '--yes']))}>
              Remove
            </Button>
          </Box>
          {noteLine}
        </Box>
      )
    }

    if (v.kind === 'add') {
      const name = () => typedName.trim() || undefined
      const hasOwn = st.accounts.some(a => a.type === 'claude-code')
      return (
        <Box flexDirection="column" gap={1}>
          <Text bold>Add a Claude account</Text>
          <Input
            key="add-name"
            label="Name "
            placeholder="empty for the next free number"
            value=""
            submitLabel="log in"
            autoFocus
            onInput={value => {
              typedName = value
            }}
            onSubmit={value => {
              typedName = value
              void act($, () => login($, name()), false)()
            }}
          />
          <Box flexDirection="column">
            <Button key="login" onPress={act($, () => login($, name()), false)}>
              Log in in the browser <Text dimColor>kept apart from Claude Code's own login</Text>
            </Button>
            <Button key="token" onPress={() => go($, { kind: 'token', name: name() })}>
              Paste a token <Text dimColor>from `claude setup-token`; valid until you revoke it</Text>
            </Button>
            {!hasOwn && (
              <Button key="claude-code" onPress={act($, () => run($, ['accounts', 'add', ...(name() ? [name()!] : []), '--claude-code']))}>
                Claude Code's own login <Text dimColor>whatever `claude` itself is logged in as</Text>
              </Button>
            )}
          </Box>
          {noteLine}
          {back}
        </Box>
      )
    }

    if (v.kind === 'token') {
      return (
        <Box flexDirection="column" gap={1}>
          <Text bold>{v.name ? `Token for account ${v.name}` : 'Token for the new account'}</Text>
          <Text dimColor>Paste what `claude setup-token` printed. It shows as you paste it.</Text>
          <Input
            key="token"
            label="Token "
            placeholder="sk-ant-oat01-…"
            submitLabel="add"
            autoFocus
            onSubmit={value => {
              if (!value.trim()) return
              void act($, () => run($, ['accounts', 'add', ...(v.name ? [v.name] : []), '--token'], value.trim() + '\n'))()
            }}
          />
          {noteLine}
          {back}
        </Box>
      )
    }

    // A browser login under way.
    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>Log in account {v.name}</Text>
        {v.opened && <Text>Finish logging in in the browser window that opened; this moves on by itself when you're done.</Text>}
        <Text>{v.opened ? 'If no window opened, open' : 'Open'} this link, log in, and paste the code the page shows below:</Text>
        <Link href={v.link}>{v.link}</Link>
        <Input
          key="code"
          label="Code "
          placeholder="only if the page shows one"
          submitLabel="send"
          autoFocus
          onSubmit={code =>
            void act($, async () => {
              if (!code.trim()) return
              await call<Login>($, `/accounts/login/${v.id}`, 'POST', { code: code.trim() })
              await go($, { ...v, checking: true })
              return 'Checking the code…'
            }, false)()
          }
        />
        {noteLine}
        <Button
          key="cancel-login"
          dimColor
          onPress={act($, async () => {
            watcher?.cancel()
            watcher = undefined
            const ended = await call<Login>($, `/accounts/login/${v.id}`, 'DELETE')
            return ended.message ?? 'Nothing was added.'
          })}
        >
          Cancel
        </Button>
      </Box>
    )
  })
}
