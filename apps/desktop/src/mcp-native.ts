/**
 * Native MCP servers for the Desktop profile.
 *
 * Up to 0.3 the catalog shipped `@wingsky-1/dsh-mcp-manager`, which kept its servers in
 * `$DSH_HOME/@wingsky-1/dsh-mcp-manager/mcp.json`. The core now carries its own manager
 * (`@deepseek-ai/dsh-mcp-manager`) whose servers are ordinary rows of the profile patch, one
 * `@deepseek-ai/dsh-mcp-manager/server` row per server. This module:
 *
 * - mounts a catalog `kind: mcp` item as such a row (first-run seed);
 * - migrates the servers of a legacy store into rows once per profile, keeping the old file
 *   under a `.migrated` name.
 *
 * Rows are appended to the profile's `cordis.patch.yml` as an `insert` block — the same shape
 * the Connectors tab writes through the config editor. An existing row with the same
 * `serverName` is never rewritten: the user may have edited it in the app.
 */

import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { mkdirSync } from 'node:fs'

/** Patch layer file of a profile the Loader reads after every bundle layer. */
export const PROFILE_PATCH_FILE = 'cordis.patch.yml'

/** Module name of the manager's one-server row plugin. */
export const NATIVE_SERVER_ROW = '@deepseek-ai/dsh-mcp-manager/server'

/** Profile marker: the legacy store was already turned into native rows. */
export const MCP_MIGRATION_MARKER = '.1c-mcp-native-migrated'

/** Legacy store locations, relative to the Harness home: current, then pre-0.2.5. */
export const LEGACY_MCP_STORES = ['@wingsky-1/dsh-mcp-manager/mcp.json', 'dsh-mcp.json']

/**
 * Servers the bundle supplies itself. They are registered as profile rows by the catalog seed
 * (v8std) or by the plugins that start them (engram, rlm, platform context, BSL checks,
 * Naparnik), so an old store entry under one of these names is a stale copy, not a user server:
 * migration skips it and never imports the old path/port.
 */
export const BUNDLED_MCP_SERVERS: readonly string[] = [
  'v8std',
  'engram',
  'rlm',
  'rlm-tools-bsl',
  '1c-platform-context',
  '1c-bsl-checks',
  '1c-naparnik',
]

/** One server as the native row config spells it (without `serverName`). */
export interface NativeServerFields {
  transport?: string
  command?: string
  args?: string[]
  env?: Record<string, string>
  cwd?: string
  url?: string
  headers?: Record<string, string>
  toolLoading?: string
  startupTimeoutMs?: number
  toolCallTimeoutMs?: number
  closeTimeoutMs?: number
  enabled?: boolean
}

function yamlValue(value: unknown): string {
  return JSON.stringify(value)
}

function stringRecord(value: unknown): Record<string, string> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const out: Record<string, string> = {}
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string') out[key] = item
  }
  return Object.keys(out).length === 0 ? undefined : out
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out = value.filter((item): item is string => typeof item === 'string')
  return out.length === 0 ? undefined : out
}

/** Reduce an arbitrary object (old store entry, catalog item) to native row fields. */
export function nativeFieldsFrom(raw: Record<string, unknown>): NativeServerFields {
  const fields: NativeServerFields = {}
  if (typeof raw.transport === 'string') fields.transport = raw.transport
  if (typeof raw.command === 'string' && raw.command !== '') fields.command = raw.command
  const args = stringArray(raw.args)
  if (args !== undefined) fields.args = args
  const env = stringRecord(raw.env)
  if (env !== undefined) fields.env = env
  if (typeof raw.cwd === 'string' && raw.cwd !== '') fields.cwd = raw.cwd
  if (typeof raw.url === 'string' && raw.url !== '') fields.url = raw.url
  const headers = stringRecord(raw.headers)
  if (headers !== undefined) fields.headers = headers
  if (typeof raw.toolLoading === 'string') fields.toolLoading = raw.toolLoading
  for (const key of ['startupTimeoutMs', 'toolCallTimeoutMs', 'closeTimeoutMs'] as const) {
    if (typeof raw[key] === 'number') fields[key] = raw[key] as number
  }
  if (typeof raw.enabled === 'boolean') fields.enabled = raw.enabled
  return fields
}

function rowIdFor(serverName: string, patchText: string): string {
  const slug = serverName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'server'
  let id = `mcp-server-${slug}`
  let index = 2
  while (patchText.includes(`id: ${yamlValue(id)}`) || patchText.includes(`id: ${id}\n`)) {
    id = `mcp-server-${slug}-${String(index)}`
    index += 1
  }
  return id
}

/** Render one `insert` block holding one server row. */
function renderRow(serverName: string, fields: NativeServerFields, id: string): string {
  const lines: string[] = [
    '- insert:',
    `    - id: ${yamlValue(id)}`,
    `      name: ${yamlValue(NATIVE_SERVER_ROW)}`,
    '      config:',
    `        serverName: ${yamlValue(serverName)}`,
  ]
  const transport = fields.transport ?? (fields.url !== undefined ? 'streamable-http' : 'stdio')
  lines.push(`        transport: ${yamlValue(transport)}`)
  if (fields.command !== undefined) lines.push(`        command: ${yamlValue(fields.command)}`)
  if (fields.args !== undefined) {
    lines.push('        args:')
    for (const arg of fields.args) lines.push(`          - ${yamlValue(arg)}`)
  }
  if (fields.env !== undefined) {
    lines.push('        env:')
    for (const [key, value] of Object.entries(fields.env)) lines.push(`          ${yamlValue(key)}: ${yamlValue(value)}`)
  }
  if (fields.cwd !== undefined) lines.push(`        cwd: ${yamlValue(fields.cwd)}`)
  if (fields.url !== undefined) lines.push(`        url: ${yamlValue(fields.url)}`)
  if (fields.headers !== undefined) {
    lines.push('        headers:')
    for (const [key, value] of Object.entries(fields.headers)) lines.push(`          ${yamlValue(key)}: ${yamlValue(value)}`)
  }
  if (fields.toolLoading !== undefined) lines.push(`        toolLoading: ${yamlValue(fields.toolLoading)}`)
  if (fields.startupTimeoutMs !== undefined) lines.push(`        startupTimeoutMs: ${String(fields.startupTimeoutMs)}`)
  if (fields.toolCallTimeoutMs !== undefined) lines.push(`        toolCallTimeoutMs: ${String(fields.toolCallTimeoutMs)}`)
  if (fields.closeTimeoutMs !== undefined) lines.push(`        closeTimeoutMs: ${String(fields.closeTimeoutMs)}`)
  // A row has no `enabled`: switching off is the loader's own `disabled` on the row.
  if (fields.enabled === false) lines.push('      disabled: true')
  return lines.join('\n')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** Whether the profile patch already carries a server row with this `serverName`. */
export function hasServerRow(patchText: string, serverName: string): boolean {
  const quoted = escapeRegExp(serverName)
  const rowPattern = new RegExp(`serverName:\\s*(["']?)${quoted}\\1\\s*(?:$|\\n|#)`, 'm')
  // A row written as JSON-flow style (`{ serverName: "x" }`) still names the same server.
  const flowPattern = new RegExp(`serverName["']?\\s*:\\s*(["'])${quoted}\\1`)
  return rowPattern.test(patchText) || flowPattern.test(patchText)
}

/** Append one native server row to the profile patch unless a row with that name exists. */
export function appendNativeServerRow(
  profileDir: string,
  serverName: string,
  fields: NativeServerFields,
  note: (message: string) => void,
): boolean {
  const path = join(profileDir, PROFILE_PATCH_FILE)
  let text = existsSync(path) ? readFileSync(path, 'utf8') : ''
  if (hasServerRow(text, serverName)) return false
  const id = rowIdFor(serverName, text)
  const block = renderRow(serverName, fields, id)
  const trimmed = text.trim()
  if (trimmed === '' || trimmed === '[]') {
    text = `${block}\n`
  } else {
    if (!text.endsWith('\n')) text += '\n'
    text += `${block}\n`
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, text)
  note(`[catalog] native mcp row added: ${serverName} (${id})`)
  return true
}

/**
 * Turn every server of the legacy `@wingsky-1/dsh-mcp-manager` store into a native row,
 * once per profile. The old file is renamed, never deleted, so a user can still read it.
 */
export function migrateLegacyMcpStore(options: {
  homeDir: string
  profileDir: string
  note: (message: string) => void
}): void {
  const marker = join(options.profileDir, MCP_MIGRATION_MARKER)
  // The check runs on every launch: plugins (engram, project properties) still write their own
  // row into the legacy store at startup, so a freshly recreated file must reach native rows too.
  const storePath = LEGACY_MCP_STORES.map(relative => join(options.homeDir, relative)).find(path => existsSync(path))
  if (storePath === undefined) {
    mkdirSync(options.profileDir, { recursive: true })
    writeFileSync(marker, `${JSON.stringify({ migrated: 0, at: new Date().toISOString() })}\n`)
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(storePath, 'utf8'))
  }
  catch (error) {
    options.note(`[catalog] legacy mcp store is not readable (${storePath}): ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  const servers = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
    ? (parsed as { servers?: unknown }).servers
    : undefined
  if (!Array.isArray(servers)) {
    options.note(`[catalog] legacy mcp store has no server list: ${storePath}`)
    return
  }
  let migrated = 0
  let skipped = 0
  for (const entry of servers) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) continue
    const record = entry as Record<string, unknown>
    const name = typeof record.name === 'string' && record.name !== '' ? record.name : undefined
    if (name === undefined) continue
    if (BUNDLED_MCP_SERVERS.includes(name)) {
      skipped += 1
      continue
    }
    if (appendNativeServerRow(options.profileDir, name, nativeFieldsFrom(record), options.note)) migrated += 1
  }
  try {
    const destination = `${storePath}.migrated`
    if (existsSync(destination)) unlinkSync(destination)
    renameSync(storePath, destination)
  }
  catch (error) {
    options.note(`[catalog] could not rename legacy mcp store: ${error instanceof Error ? error.message : String(error)}`)
  }
  mkdirSync(options.profileDir, { recursive: true })
  writeFileSync(marker, `${JSON.stringify({ migrated, skipped, at: new Date().toISOString() })}\n`)
  options.note(`[catalog] legacy mcp servers migrated to native rows: ${String(migrated)}, skipped bundled: ${String(skipped)}`)
}
