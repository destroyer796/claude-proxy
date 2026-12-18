/** @jsxImportSource @opentui/solid */
// An OpenCode TUI plugin for claude-proxy: a status line under the prompt with
// the account in use and how full its limits are, and a /proxy picker that
// switches accounts and checks their usage without asking the model.
import { Plugin } from "@opencode/plugin/tui"
import type { Context } from "@opencode/plugin/tui"
import { createSignal, For, Show } from "solid-js"

type Window = { utilization: number; resets_at: number }
type Account = {
  name: string
  login: string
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

const WINDOW_NAMES: Record<string, string> = { five_hour: "5h", seven_day: "week" }
const STRATEGIES: Record<string, string> = {
  "most-room": "the most room left",
  "in-order": "the first with room",
}

export default Plugin.define({
  id: "claude-proxy.status",
  setup(context: Context) {
    const url = String(context.options.url ?? "http://127.0.0.1:8789").replace(/\/$/, "")
    const every = Number(context.options.interval ?? 5) * 1000
    const headers: Record<string, string> = { "content-type": "application/json" }
    if (context.options.password) headers["x-api-key"] = String(context.options.password)

    const [health, setHealth] = createSignal<Health | undefined>()
    const [offline, setOffline] = createSignal(false)

    async function request(path: string, body?: object): Promise<Health> {
      const res = await fetch(url + path, {
        method: body ? "POST" : "GET",
        headers,
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(body ? 90_000 : 3_000),
      })
      const data = await res.json()
      if (!res.ok) throw new Error(data?.error?.message ?? `HTTP ${res.status}`)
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

    async function pick() {
      let h: Health
      try {
        h = await request("/health")
        setHealth(h)
      } catch (e) {
        context.ui.toast.show({ title: "claude-proxy", message: `Can't reach ${url}: ${(e as Error).message}`, variant: "error" })
        return
      }
      let checking = false
      const shown = context.ui.dialog.select<string>({
        title: "Claude accounts",
        current: h.account_mode,
        options: [
          {
            title: "auto",
            value: "auto",
            description: `account with ${STRATEGIES[h.strategy] ?? h.strategy}`,
            footer: h.account_mode === "auto" ? `next: ${h.next_account ?? "none"}` : undefined,
          },
          ...h.accounts.map((a) => ({
            title: `${a.name}  ${a.login}`,
            value: a.name,
            description: describe(a),
            footer:
              [a.name === h.last_account && "in use", a.cap && `cap ${a.cap}%`, a.seen_at && `as of ${clock(Date.parse(a.seen_at))}`]
                .filter(Boolean)
                .join(" · ") || undefined,
            disabled: !a.enabled,
          })),
        ],
        actions: [
          {
            bind: "ctrl+r",
            title: "Check usage now",
            selection: "none",
            onTrigger: () => {
              checking = true
              context.ui.toast.show({ title: "claude-proxy", message: "Checking every account's usage…" })
              request("/accounts", { check: true })
                .then((fresh) => {
                  setHealth(fresh)
                  pick()
                })
                .catch((e) => context.ui.toast.show({ title: "claude-proxy", message: (e as Error).message, variant: "error" }))
            },
          },
        ],
      })
      context.ui.dialog.set({ size: "large" })
      const choice = await shown
      if (choice === undefined || checking || choice === h.account_mode) return
      try {
        setHealth(await request("/accounts", { use: choice }))
        context.ui.toast.show({
          title: "claude-proxy",
          message: choice === "auto" ? "Back to auto: accounts are chosen by the strategy" : `Every conversation now goes to account ${choice}`,
          variant: "success",
        })
      } catch (e) {
        context.ui.toast.show({ title: "claude-proxy", message: (e as Error).message, variant: "error" })
      }
    }

    context.keymap.layer(() => ({
      mode: "global",
      commands: [
        {
          id: "claude-proxy.accounts",
          title: "Claude proxy accounts",
          description: "See each account's usage and switch between them",
          group: "Claude proxy",
          palette: true,
          slash: { name: "proxy" },
          run: () => {
            pick()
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
