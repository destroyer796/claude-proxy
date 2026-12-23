import { expect, test } from 'claude-code/testing'

const PANE = {
  plugin: 'proxy-accounts',
  component: 'Pane',
  requestId: 'claude-proxy',
  props: {
    title: 'Claude proxy',
    isFocused: true,
    bodyColumns: 100,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const HOUR = 3600

// `/proxy <args>` as the person types it at the prompt.
const slash = (args: string) => ({
  command: 'proxy',
  args,
  origin: { kind: 'composer' as const },
  presentation: { isFullscreen: true, columns: 120 },
})

// A fake claude-proxy: its /health, and the commands it was asked to run.
function fakeProxy(on: any) {
  const ran: { args: string[]; input?: string }[] = []
  const seen: { url: string; headers: Record<string, string> }[] = []
  const now = Math.floor(Date.now() / 1000)
  const health = {
    account_mode: 'auto',
    strategy: 'most-room',
    next_account: 'Rudy',
    last_account: 'Rudy',
    accounts: [
      {
        name: 'Liam',
        login: "Claude Code's own login",
        type: 'claude-code',
        enabled: true,
        usage: 0.52,
        windows: { five_hour: { utilization: 0.11, resets_at: now + 2 * HOUR }, seven_day: { utilization: 0.95, resets_at: now + 50 * HOUR } },
        served: 8,
      },
      { name: 'Rudy', login: 'token', type: 'token', enabled: true, usage: 0.38, cap: 80, served: 17 },
    ],
  }
  on('env.get', (_: unknown, e: { name: string }) => ({
    value: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9999/claude-code', ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: sekrit', HOME: '/home/t' }[e.name],
  }))
  on('fs.read', () => ({ deny: 'no such file' }))
  on('clock.now', () => ({ value: now * 1000 }))
  on('clock.every', () => ({ value: undefined }))
  on('command.register', () => ({ value: { command: 'proxy' } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.close', () => ({ value: undefined }))
  on('http.fetch', (_: unknown, e: { url: string; init: { method?: string; body?: string; headers: Record<string, string> } }) => {
    seen.push({ url: e.url, headers: e.init.headers })
    const path = new URL(e.url).pathname
    if (path === '/health') return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify(health) } }
    if (path === '/accounts/command') {
      const body = JSON.parse(e.init.body!)
      ran.push(body)
      if (body.args[0] === 'use') health.account_mode = body.args[1]
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ ...health, output: `ran ${body.args.join(' ')}\n  claude-proxy use auto   go back` }) } }
    }
    return { value: { status: 404, ok: false, headers: {}, text: '{"error":{"message":"nope"}}' } }
  })
  return { ran, seen, health }
}

test('/proxy with a command runs it on the proxy, for the person alone', async ($, on) => {
  const proxy = fakeProxy(on)
  const result = await $.command.run(slash('cap 1 80'))

  expect(proxy.ran).toEqual([{ args: ['accounts', 'cap', '1', '80'] }])
  expect(result.isTextDisplayOnly).toBe(true)
  expect(result.text).toContain('ran accounts cap 1 80')
  expect(result.text).toContain('/proxy use auto')
  // The proxy is the one the session runs on, with its password.
  expect(proxy.seen[0]!.url).toBe('http://127.0.0.1:9999/accounts/command')
  expect(proxy.seen[0]!.headers['x-api-key']).toBe('sekrit')
})

test('an unknown command is refused without calling the proxy', async ($, on) => {
  const proxy = fakeProxy(on)
  const result = await $.command.run(slash('frobnicate'))

  expect(result.text).toContain("There's no command frobnicate")
  expect(proxy.ran).toEqual([])
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`the pane shows usage and pins an account (${surface})`, async ($, on) => {
    const proxy = fakeProxy(on)
    await $.command.run(slash(''))
    const ui = await $.ui.mount({ ...PANE, surface })

    expect(await ui.find({ type: 'Text', text: /^11% used$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^95% used$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /^resets in 2d 2h$/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /usage unknown until its first call/ })).toBeTruthy()
    expect(await ui.find({ type: 'Text', text: /cap 80%/ })).toBeTruthy()

    await ui.press({ key: 'use:Liam' })
    expect(proxy.ran).toEqual([{ args: ['use', 'Liam'] }])
    expect((await ui.find({ type: 'Text', text: /Every conversation now goes to account Liam/ }))).toBeTruthy()
    await ui.unmount()
  })

  test(`manage renames and caps an account (${surface})`, async ($, on) => {
    const proxy = fakeProxy(on)
    await $.command.run(slash(''))
    const ui = await $.ui.mount({ ...PANE, surface })

    await ui.press({ key: 'manage:Rudy' })
    await ui.press({ key: 'rename' })
    await ui.input({ key: 'rename', text: 'work' })
    expect(proxy.ran.at(-1)).toEqual({ args: ['accounts', 'rename', 'Rudy', 'work'] })

    await ui.press({ key: 'manage:Rudy' })
    await ui.press({ key: 'cap' })
    await ui.input({ key: 'cap', text: '' })
    expect(proxy.ran.at(-1)).toEqual({ args: ['accounts', 'cap', 'Rudy', 'off'] })
    await ui.unmount()
  })
}

test('the bars are as full as the limits, and fit the pane', async ($, on) => {
  const proxy = fakeProxy(on)
  await $.command.run(slash(''))
  for (const [bodyColumns, columns] of [[100, 40], [57, 20], [30, 10]] as const) {
    for (const placement of ['dock', 'inline'] as const) {
      const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns, placement }, surface: 'terminal' })
      const bars = (await ui.findAll({ type: 'Text', text: /^[█▏▎▍▌▋▊▉ ]+$/ })).map(b => b.text)
      expect(bars.map(b => b.length)).toEqual([columns, columns])
      expect(bars[1]!.split('█').length - 1).toBe(Math.floor(columns * 0.95))
      await ui.unmount()
    }
  }
  expect(proxy.ran).toEqual([])
})

test('/proxy remove asks first, in the pane', async ($, on) => {
  const proxy = fakeProxy(on)
  await $.command.run(slash('rm Rudy'))
  expect(proxy.ran).toEqual([])

  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /Remove account Rudy\?/ })).toBeTruthy()
  await ui.press({ key: 'confirm-remove' })
  expect(proxy.ran).toEqual([{ args: ['accounts', 'remove', 'Rudy', '--yes'] }])
  await ui.unmount()
})

test('a proxy that is down says so in the pane', async ($, on) => {
  on('env.get', () => ({ value: undefined }))
  on('fs.read', () => ({ deny: 'no such file' }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('http.fetch', () => ({ deny: 'connection refused' }))
  on('clock.now', () => ({ value: Date.now() }))
  on('clock.every', () => ({ value: undefined }))
  await $.command.run(slash(''))
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })

  expect((await ui.find({ type: 'Text', text: /Can't reach claude-proxy/ }))?.text).toContain('127.0.0.1:8789')
  await ui.unmount()
})

for (const surface of ['terminal', 'desktop'] as const) {
  test(`manage replaces a token account's token, sent as input (${surface})`, async ($, on) => {
    const proxy = fakeProxy(on)
    await $.command.run(slash(''))
    const ui = await $.ui.mount({ ...PANE, surface })

    // Claude Code's own login has no token to replace.
    await ui.press({ key: 'manage:Liam' })
    expect(await ui.find({ type: 'Button', key: 'retoken' })).toBeFalsy()
    await ui.press({ key: 'back' })

    await ui.press({ key: 'manage:Rudy' })
    await ui.press({ key: 'retoken' })
    await ui.input({ key: 'retoken', text: '  sk-ant-oat01-new  ' })
    expect(proxy.ran.at(-1)).toEqual({ args: ['accounts', 'token', 'Rudy'], input: 'sk-ant-oat01-new\n' })
    await ui.unmount()
  })
}

test('/proxy token NAME TOKEN replaces it; without a token it asks in the pane', async ($, on) => {
  const proxy = fakeProxy(on)
  await $.command.run(slash('token Rudy sk-ant-oat01-typed'))
  expect(proxy.ran).toEqual([{ args: ['accounts', 'token', 'Rudy'], input: 'sk-ant-oat01-typed\n' }])

  const result = await $.command.run(slash('token Rudy'))
  expect(result.text).toContain("Paste account Rudy's new token")
  const ui = await $.ui.mount({ ...PANE, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /New token for account Rudy/ })).toBeTruthy()
  await ui.unmount()
})
