/** In-memory state shared by the handlers and the gateway supervisor. */

import type { ChildProcess } from 'node:child_process'

export type Phase = 'stopped' | 'starting' | 'running' | 'error'

export const rt = {
  child: null as ChildProcess | null,
  phase: 'stopped' as Phase,
  desiredRunning: false,
  restartAttempts: 0,
  lastError: null as string | null,
  models: [] as string[],
  modelsAt: 0,
  transport: null as string | null,
  startedAt: 0,
  logTail: '',
  /** Port and upstream the running child was started with. */
  port: 0,
  upstream: '',
  /** /v1 requests seen by the running gateway; proves the provider points here. */
  servedRequests: 0,
  /** Host header of the last provider request: the address it was sent to. */
  observedHost: '',
  /** Whether an upstream API key is stored in host.secrets; null = not read yet. */
  hasUpstreamKey: null as boolean | null,
  /** Whether the host still has this plugin's provider entry. */
  providerState: 'unknown' as 'unknown' | 'ok' | 'missing',
}

export function resetModels(): void {
  rt.models = []
  rt.modelsAt = 0
}
