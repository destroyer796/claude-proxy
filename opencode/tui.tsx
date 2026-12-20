/** @jsxImportSource @opentui/solid */
// An OpenCode TUI plugin for claude-proxy: a status line under the prompt with
// the account in use and how full its limits are, and /proxy, a menu for the
// accounts that also takes every `claude-proxy` command (`/proxy accounts cap
// 1 80`). None of it asks the model anything.
import { Plugin } from "@opencode/plugin/tui"
import { spawn } from "node:child_process"
import { createSignal, For, Show } from "solid-js"

type Window = { utilization: number; resets_at: number }
type Account = {
  name: string
  login: string
  type: string
  enabled: boolean
  cap?: number
  usage: number
  windows?: Record<string, Window>
  seen_at?: string
  limited_until?: string
  error?: string
  served: number
}
type Health = {
  account_mode: string
  strategy: string
  next_account?: string
  last_account?: string
  accounts: Account[]
}
type Login = { id: string; name: string; status: string; message?: string; browser_url?: string; url?: string }

const COMMANDS = ["accounts", "use", "strategy", "help"]
const ACCOUNT_COMMANDS = ["list", "check", "add", "rename", "mv", "token", "remove", "rm", "enable", "disable", "cap", "order"]
const WINDOW_NAMES: Record<string, string> = { five_hour: "5h", seven_day: "week" }
const STRATEGIES: Record<string, string> = {
  "most-room": "the account with the most room left",
  "in-order": "the first account with room",
}

export default Plugin.define({
  id: "claude-proxy.status",
  setup(context) {
    const url = String(context.options.url ?? "http://127.0.0.1:8789").replace(/\/$/, "")
    const every = Number(context.options.interval ?? 5) * 1000
    const headers: Record<string, string> = { "content-type": "application/json" }
    if (context.options.password) headers["x-api-key"] = String(context.options.password)

    const [health, setHealth] = createSignal<Health | undefined>()
    const [offline, setOffline] = createSignal(false)

    async function call<T>(path: string, method = "GET", body?: object): Promise<T> {
      const res = await fetch(url + path, {
        method,
        headers,
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(method === "GET" ? 3_000 : 90_000),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data?.error?.message ?? `HTTP ${res.status}`)
      return data
    }

    async function request(path: string, body?: object): Promise<Health> {
      const data = await call<Health>(path, body ? "POST" : "GET", body)
      if (!Array.isArray(data.accounts)) throw new Error("the proxy didn't list its accounts (wrong password?)")
      return data
    }

    async function poll() {
      try {
        setHealth(await request("/health"))
        setOffline(false)
      } catch {
        setOffline(true)
      }
    }
    poll()
    const timer = setInterval(poll, every)

    // A window past its reset counts as empty, as in the proxy.
    const windows = (a: Account) =>
      Object.entries(a.windows ?? {}).map(([name, w]) => ({
        name: WINDOW_NAMES[name] ?? name,
        used: w.resets_at * 1000 > Date.now() ? w.utilization : 0,
        resets: w.resets_at * 1000,
      }))
    const percent = (used: number) => `${Math.round(used * 100)}%`
    const fuller = (a: Account) => windows(a).reduce((max, w) => (w.used > max.used ? w : max), { name: "", used: 0, resets: 0 })
    const unavailable = (a: Account) => !!a.limited_until

    const tone = (used: number) => {
      const t = context.theme.text
      if (used >= 0.9) return t.feedback.error.base
      if (used >= 0.7) return t.feedback.warning.base
      return t.muted
    }

    const clock = (ms: number) => {
      const at = new Date(ms)
      const time = at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hour12: false })
      return ms - Date.now() < 86_400_000 ? time : `${at.toLocaleDateString([], { weekday: "short" })} ${time}`
    }

    const describe = (a: Account) => {
      if (!a.enabled) return "disabled"
      const parts = windows(a).map((w) => `${w.name} ${percent(w.used)} (resets ${clock(w.resets)})`)
      if (parts.length === 0) return "usage unknown until its first call"
      if (unavailable(a)) parts.unshift(`unavailable until ${clock(Date.parse(a.limited_until!))}`)
      return parts.join(" · ")
    }

    // The pinned account, which every conversation moves to on its next
    // message; otherwise the one the latest call went to, which is where a
    // running conversation stays, or before any call the one the next would
    // go to.
    const current = () => {
      const h = health()
      const name = h && (h.account_mode !== "auto" ? h.account_mode : (h.last_account ?? h.next_account))
      return h?.accounts.find((a) => a.name === name)
    }

    function Status() {
      const t = context.theme.text
      return (
        <Show
          when={!offline()}
          fallback={<text fg={t.feedback.error.base}>claude-proxy offline</text>}
        >
          <Show when={current()}>
            {(a) => (
              <box flexDirection="row" flexShrink={0} gap={1}>
                <text fg={t.muted}>claude</text>
                <text fg={t.base}>{a().name}</text>
                <Show when={health()?.account_mode !== "auto"}>
                  <text fg={t.faint}>pinned</text>
                </Show>
                <Show when={windows(a()).length > 0} fallback={<text fg={t.faint}>usage unknown</text>}>
                  <For each={windows(a())}>{(w) => <text fg={tone(w.used)}>{`${w.name} ${percent(w.used)}`}</text>}</For>
                </Show>
                <For each={health()!.accounts.filter((o) => o.name !== a().name && o.enabled)}>
                  {(o) => (
                    <text fg={unavailable(o) ? t.feedback.error.base : tone(fuller(o).used)}>
                      {unavailable(o)
                        ? `· ${o.name} unavailable`
                        : `· ${o.name} ${fuller(o).name ? `${fuller(o).name} ${percent(fuller(o).used)}` : "?"}`}
                    </text>
                  )}
                </For>
              </box>
            )}
          </Show>
        </Show>
      )
    }

    const toast = (message: string, variant?: "success" | "error") => context.ui.toast.show({ title: "claude-proxy", message, variant })
    const failed = (e: unknown) => toast((e as Error).message, "error")

    // The CLI's own words, with its commands written as /proxy ones.
    const asSlash = (text: string) =>
      text
        .split("\n")
        .filter((line) => !/^\s*claude-proxy\s{2,}run the proxy/.test(line))
        .map((line) =>
          line
            .replace(/^(\s+)claude-proxy (.*?)(\s{2,})/, "$1/proxy $2$3      ")
            .replace(/^(\s+)claude-proxy /, "$1/proxy ")
            .replace(/`claude-proxy /g, "`/proxy "),
        )
        .join("\n")

    // Runs a `claude-proxy` command on the proxy, the same as in a terminal.
    async function run(args: string[], input?: string) {
      const result = await call<Health & { output: string }>("/accounts/command", "POST", { args, input })
      setHealth(result)
      return asSlash(result.output)
    }

    async function show(output: string) {
      if (!output.includes("\n")) return toast(output, "success")
      const shown = context.ui.dialog.alert({ title: "claude-proxy", message: output })
      context.ui.dialog.set({ size: "xlarge" })
      await shown
    }

    async function select<Value>(options: Parameters<typeof context.ui.dialog.select<Value>>[0]) {
      const shown = context.ui.dialog.select<Value>(options)
      context.ui.dialog.set({ size: "large" })
      return shown
    }

    const isLocal = () => ["127.0.0.1", "localhost", "[::1]", "::1"].includes(new URL(url).hostname)

    function openBrowser(link: string) {
      const [command, ...args] =
        process.platform === "darwin" ? ["open", link] : process.platform === "win32" ? ["cmd", "/c", "start", "", link] : ["xdg-open", link]
      try {
        spawn(command, args, { detached: true, stdio: "ignore" }).on("error", () => {}).unref()
      } catch {}
    }

    // `/proxy accounts cap 1 80`, or `/proxy cap 1 80` for short.
    async function slash(input?: string) {
      const args = [...(input ?? "").matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3])
      if (args.length === 0) return menu()
      if (ACCOUNT_COMMANDS.includes(args[0])) args.unshift("accounts")
      if (!COMMANDS.includes(args[0])) return toast(`There's no command ${args[0]}. /proxy help lists them.`, "error")

      const [command, sub, ...rest] = args
      const named = rest.filter((a) => !a.startsWith("-"))
      try {
        if (command === "accounts" && sub === "add" && rest.includes("--token")) return await addToken(named[0], named[1])
        if (command === "accounts" && sub === "add" && !rest.includes("--claude-code")) return await login(named[0])
        if (command === "accounts" && sub === "token" && named[0]) return await retoken(named[0], named[1])
        if (command === "accounts" && (sub === "remove" || sub === "rm") && named[0] && !rest.some((a) => a === "--yes" || a === "-y"))
          return await remove(named[0])
        const output = await run(args)
        await show(command === "help" ? `${output}\n\n/proxy on its own opens a menu that does all of this.` : output)
      } catch (e) {
        failed(e)
      }
    }

    async function fresh() {
      const h = await request("/health")
      setHealth(h)
      return h
    }

    // The accounts, their usage, and everything that can be done to them.
    async function menu(): Promise<void> {
      let h: Health
      try {
        h = await fresh()
      } catch (e) {
        return toast(`Can't reach ${url}: ${(e as Error).message}`, "error")
      }
      let next: (() => Promise<void>) | undefined
      const choice = await select<string>({
        title: "Claude accounts",
        current: h.account_mode,
        options: [
          {
            title: "auto",
            value: "auto",
            description: `picks ${STRATEGIES[h.strategy] ?? h.strategy}`,
            footer: h.account_mode === "auto" ? `next: ${h.next_account ?? "none"}` : undefined,
            category: "Send new conversations to",
          },
          ...h.accounts.map((a) => ({
            title: `${a.name}  ${a.login}`,
            value: a.name,
            description: describe(a),
            footer:
              [a.name === h.last_account && "in use", a.cap && `cap ${a.cap}%`, a.seen_at && `as of ${clock(Date.parse(a.seen_at))}`]
                .filter(Boolean)
                .join(" · ") || undefined,
            category: "Send new conversations to",
          })),
          { title: "Add an account…", value: "@add", description: "log in in the browser, or paste a token", category: "More" },
          { title: `Strategy: ${h.strategy}…`, value: "@strategy", description: `auto picks ${STRATEGIES[h.strategy] ?? h.strategy}`, category: "More" },
          { title: "Check usage now", value: "@check", description: "a one-word Haiku call on each account", category: "More" },
        ],
        actions: [
          {
            bind: "ctrl+e",
            title: "Manage account",
            onTrigger: (value) => {
              if (!h.accounts.some((a) => a.name === value)) return
              next = () => manage(value)
              context.ui.dialog.clear()
            },
          },
          {
            bind: "ctrl+r",
            title: "Check usage now",
            selection: "none",
            onTrigger: () => {
              next = check
              context.ui.dialog.clear()
            },
          },
        ],
      })
      try {
        if (next) await next()
        else if (choice === "@add") await add()
        else if (choice === "@strategy") await strategy()
        else if (choice === "@check") await check()
        else if (choice !== undefined && !h.accounts.find((a) => a.name === choice)?.enabled && choice !== "auto") await manage(choice)
        else {
          if (choice !== undefined && choice !== h.account_mode) {
            await run(["use", choice])
            toast(choice === "auto" ? "Back to auto: accounts are chosen by the strategy" : `Every conversation now goes to account ${choice}`, "success")
          }
          return
        }
      } catch (e) {
        failed(e)
      }
      return menu()
    }

    async function manage(name: string) {
      const h = health()
      const a = h?.accounts.find((o) => o.name === name)
      if (!h || !a) return
      const at = h.accounts.indexOf(a)
      const options = [
        a.enabled && h.account_mode !== name && { title: "Use only this account", value: "use", description: "every conversation moves to it on its next message" },
        h.account_mode === name && { title: "Stop using only this account", value: "auto", description: "back to auto" },
        { title: "Rename…", value: "rename", description: "it keeps its usage and conversations" },
        a.type === "token" && { title: "Replace its token…", value: "token", description: "keeps its name, place, cap and usage" },
        { title: a.cap ? `Change its cap (${a.cap}%)…` : "Set a cap…", value: "cap", description: "no new conversations once a window passes it" },
        a.enabled
          ? { title: "Disable", value: "disable", description: "keep it, but send it nothing new" }
          : { title: "Enable", value: "enable", description: "send it conversations again" },
        at > 0 && { title: "Move up", value: "up", description: "in-order uses the accounts top to bottom" },
        at < h.accounts.length - 1 && { title: "Move down", value: "down", description: "in-order uses the accounts top to bottom" },
        { title: "Remove…", value: "remove", description: a.type === "login" ? "logs it out and deletes its login folder" : "forgets it" },
      ].filter((o) => !!o) as { title: string; value: string; description: string }[]
      const choice = await select<string>({ title: `Account ${name} · ${a.login}`, options })
      if (choice === undefined) return

      if (choice === "use" || choice === "auto") return toast(await run(["use", choice === "use" ? name : "auto"]), "success")
      if (choice === "enable" || choice === "disable") return toast(await run(["accounts", choice, name]), "success")
      if (choice === "remove") return remove(name)
      if (choice === "token") return retoken(name)
      if (choice === "up" || choice === "down") {
        const names = h.accounts.map((o) => o.name)
        const to = choice === "up" ? at - 1 : at + 1
        ;[names[at], names[to]] = [names[to], names[at]]
        return toast(await run(["accounts", "order", ...names]), "success")
      }
      if (choice === "rename") {
        const shown = await context.ui.dialog.prompt({ title: `Rename account ${name}`, description: "Letters, digits, '.', '-' or '_', at most 32.", value: name })
        const renamed = shown?.trim()
        if (!renamed || renamed === name) return
        return toast(await run(["accounts", "rename", name, renamed]), "success")
      }
      if (choice === "cap") {
        const shown = await context.ui.dialog.prompt({
          title: `Cap for account ${name}`,
          description: "A whole percent from 1 to 100, or off. Past it in either window, the account gets no new conversations.",
          value: a.cap ? String(a.cap) : "",
          placeholder: "80",
        })
        if (shown === undefined) return
        return toast(await run(["accounts", "cap", name, shown.trim() || "off"]), "success")
      }
    }

    async function remove(name: string) {
      const a = health()?.accounts.find((o) => o.name === name)
      const sure = await context.ui.dialog.confirm({
        title: `Remove account ${name}?`,
        message:
          a?.type === "login"
            ? "This logs it out and deletes its login folder. You'd have to log in again to add it back."
            : a?.type === "token"
              ? "The proxy forgets its token. The token stays valid until you revoke it in your Claude account settings."
              : "The proxy stops using it.",
        label: { confirm: "Remove", cancel: "Keep it" },
      })
      if (sure) toast(await run(["accounts", "remove", name, "--yes"]), "success")
    }

    async function strategy() {
      const h = health()
      const choice = await select<string>({
        title: "How auto picks an account",
        current: h?.strategy,
        options: [
          { title: "most-room", value: "most-room", description: "the account whose fuller window is emptiest" },
          { title: "in-order", value: "in-order", description: "the first in the list that isn't full or past its cap" },
        ],
      })
      if (choice && choice !== h?.strategy) toast(await run(["strategy", choice]), "success")
    }

    async function check() {
      toast("Checking every account's usage…")
      setHealth(await request("/accounts", { check: true }))
    }

    async function add() {
      const h = health()
      const how = await select<string>({
        title: "Add a Claude account",
        options: [
          { title: "Log in in the browser", value: "login", description: "kept apart from Claude Code's own login" },
          { title: "Paste a token", value: "token", description: "from `claude setup-token`; valid until you revoke it" },
          ...(h?.accounts.some((a) => a.type === "claude-code")
            ? []
            : [{ title: "Claude Code's own login", value: "claude-code", description: "whatever `claude` itself is logged in as" }]),
        ],
      })
      if (!how) return
      const name = await context.ui.dialog.prompt({
        title: "Name the new account",
        description: "Letters, digits, '.', '-' or '_'. Leave it empty for the next free number.",
        placeholder: "work",
      })
      if (name === undefined) return
      const given = name.trim() || undefined
      if (how === "login") return login(given)
      if (how === "token") return addToken(given)
      toast(await run(["accounts", "add", ...(given ? [given] : []), "--claude-code"]), "success")
    }

    // A new token for a token account; it goes to the proxy as input.
    async function retoken(name: string, token?: string) {
      token ??= await context.ui.dialog.prompt({
        title: `New token for account ${name}`,
        description: "Paste what `claude setup-token` printed. It shows as you paste it. The account keeps its name, place, cap and usage.",
        placeholder: "sk-ant-oat01-…",
      })
      if (!token?.trim()) return
      toast(await run(["accounts", "token", name], token.trim() + "\n"), "success")
    }

    async function addToken(name?: string, token?: string) {
      token ??= await context.ui.dialog.prompt({
        title: name ? `Token for account ${name}` : "Token for the new account",
        description: "Paste what `claude setup-token` printed. It shows as you paste it.",
        placeholder: "sk-ant-oat01-…",
      })
      if (!token?.trim()) return
      toast(await run(["accounts", "add", ...(name ? [name] : []), "--token"], token.trim() + "\n"), "success")
    }

    // A browser login runs on the proxy. Its link is opened here when the
    // proxy is on this machine; the other link works anywhere and shows a
    // code to paste back.
    async function login(name?: string) {
      const started = await call<Login>("/accounts/login", "POST", { name })
      const path = `/accounts/login/${started.id}`
      const opened = isLocal() && !!started.browser_url
      if (opened) openBrowser(started.browser_url!)

      let ended: Login | undefined
      const watch = setInterval(async () => {
        try {
          const now = await call<Login>(path)
          if (now.status !== "waiting" && !ended) {
            ended = now
            context.ui.dialog.clear()
          }
        } catch {}
      }, 1000)
      try {
        while (!ended) {
          const code = await context.ui.dialog.prompt({
            title: `Log in account ${started.name}`,
            description:
              (opened ? "Finish logging in in the browser window that opened; this closes by itself when you're done.\n\n" : "") +
              `${opened ? "If no window opened, open" : "Open"} this link, log in, and paste the code the page shows here:\n${started.url ?? started.browser_url}`,
            placeholder: "Code (only if the page shows one)",
          })
          if (ended) break
          if (code === undefined) {
            ended = await call<Login>(path, "DELETE")
            break
          }
          if (code.trim()) {
            await call<Login>(path, "POST", { code: code.trim() })
            toast("Checking the code…")
            for (let i = 0; i < 30 && !ended; i++) await new Promise((r) => setTimeout(r, 500))
          }
        }
      } finally {
        clearInterval(watch)
      }
      if (ended.status === "done") {
        toast(ended.message ?? `Added account ${started.name}`, "success")
        await fresh().catch(() => {})
      } else {
        toast(ended.message ?? "Nothing was added.", ended.status === "cancelled" ? undefined : "error")
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "claude-proxy.accounts",
          title: "Claude proxy accounts",
          description: "See each account's usage, switch, add, rename, cap or remove them",
          group: "Claude proxy",
          palette: true,
          slash: { name: "proxy", arguments: true },
          run: (input) => {
            slash(input)
          },
        },
      ],
    }))

    const unslot = context.ui.slot({ append: "prompt.footer.status", render: () => <Status /> })

    return () => {
      clearInterval(timer)
      unslot()
    }
  },
})
