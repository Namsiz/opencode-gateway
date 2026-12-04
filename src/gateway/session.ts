/**
 * Per-conversation wire identity.
 *
 * The official client keeps one `ses_` id per conversation and freezes the
 * date/environment baseline at session start. The gateway has no DSH session to
 * borrow, so it derives a stable key from the client's session header or from
 * the conversation's opening content, then parks the minted id here.
 */

import { createHash } from 'node:crypto'
import {
  environmentInstructions,
  mintSessionId,
  systemUpdateBlock,
} from '../upstream/opencode-protocol.js'

export interface SessionBaseline {
  instructions: string
  env: string
  date: string
}

export interface SessionState {
  /** `ses_...` id sent upstream. */
  id: string
  /** Frozen system-prompt instructions (date line + `<env>` block). */
  instructions: string
  /**
   * Set when the current date/environment differs from the frozen baseline.
   * The client's history never carries the injected text, so it is re-appended
   * as a `<system-update>` user message on every later request in the session.
   */
  systemUpdate?: string
}

interface Entry extends SessionBaseline {
  id: string
  touched: number
}

export interface SessionRegistryOptions {
  /** Current environment block for the gateway's workspace. */
  environmentBlock: () => string
  /** Injectable clock (tests). */
  now?: () => Date
  maxEntries?: number
}

/** Stable conversation key: explicit client header wins, else the first turn. */
export function conversationKey(input: {
  headerSessionId?: string
  model: string
  firstUserText: string
}): string {
  const header = input.headerSessionId?.trim()
  if (header) return `h:${header.slice(0, 200)}`
  return `c:${createHash('sha1').update(`${input.model}\n${input.firstUserText.slice(0, 4000)}`).digest('hex').slice(0, 24)}`
}

export class SessionRegistry {
  private readonly entries = new Map<string, Entry>()
  private readonly maxEntries: number
  private readonly now: () => Date

  constructor(private readonly options: SessionRegistryOptions) {
    this.maxEntries = Math.max(1, options.maxEntries ?? 256)
    this.now = options.now ?? (() => new Date())
  }

  resolve(key: string): SessionState {
    const date = this.now().toDateString()
    const env = this.options.environmentBlock()
    const touched = this.now().getTime()
    let entry = this.entries.get(key)
    if (!entry) {
      entry = { id: mintSessionId(), instructions: environmentInstructions(env, date), env, date, touched }
      this.evictIfNeeded()
      this.entries.set(key, entry)
    } else {
      entry.touched = touched
    }
    const changed = entry.env !== env || entry.date !== date
    return {
      id: entry.id,
      instructions: entry.instructions,
      ...(changed ? { systemUpdate: systemUpdateBlock(environmentInstructions(env, date)) } : {}),
    }
  }

  get size(): number {
    return this.entries.size
  }

  private evictIfNeeded(): void {
    if (this.entries.size < this.maxEntries) return
    let oldestKey: string | undefined
    let oldest = Number.POSITIVE_INFINITY
    for (const [key, entry] of this.entries) {
      if (entry.touched < oldest) { oldest = entry.touched; oldestKey = key }
    }
    if (oldestKey !== undefined) this.entries.delete(oldestKey)
  }
}
