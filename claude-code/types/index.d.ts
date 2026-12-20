export type UsageWindow = { utilization: number; resets_at: number }

export type Account = {
  name: string
  login: string
  type: string
  enabled: boolean
  cap?: number
  usage: number
  windows?: Record<string, UsageWindow>
  seen_at?: string
  limited_until?: string
  error?: string
  served: number
}

export type Health = {
  account_mode: string
  strategy: string
  next_account?: string
  last_account?: string
  accounts: Account[]
}

// What the pane shows: the menu, or one step of an action.
export type View =
  | { kind: 'menu' }
  | { kind: 'manage'; name: string }
  | { kind: 'rename'; name: string }
  | { kind: 'cap'; name: string }
  | { kind: 'retoken'; name: string }
  | { kind: 'remove'; name: string }
  | { kind: 'add' }
  | { kind: 'token'; name?: string }
  | { kind: 'login'; id: string; name: string; link: string; opened: boolean; checking: boolean }

// The line under the menu: what the last action did, or why it failed.
export type Note = { text: string; isError: boolean }

declare module 'claude-code' {
  interface PluginState {
    'proxy-accounts': {
      health: Shaped<Health | null>
      offline: Shaped<string | null>
      view: Shaped<View>
      note: Shaped<Note | null>
    }
  }
}
