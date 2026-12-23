/** First-run catalog seeding: what it decides, what it writes, and what it leaves alone. */

import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  AGENT_TEAMS_PATCH_ID,
  CATALOG_MARKER_NAME,
  MARKET_INDEX_PATCH_ID,
  PAYLOAD_HOME_DIR,
  catalogFingerprint,
  catalogPending,
  ensureAgentTeams,
  ensureMarketIndex,
  readCatalogManifest,
  seedShippedCatalog,
  type CatalogSeedOptions,
} from '../src/catalog-seed.ts'
import { LEGACY_MCP_STORES, MCP_MIGRATION_MARKER, NATIVE_SERVER_ROW } from '../src/mcp-native.ts'
import { load } from 'js-yaml'

/** Pre-0.2.5 store file name (home root), the second legacy location. */
const LEGACY_SINGLE_STORE = LEGACY_MCP_STORES[1] ?? 'dsh-mcp.json'

/** One throwaway catalog, profile, and home per case; seeding never touches the test runner's own paths. */
function fixture(
  files: Readonly<Record<string, string>>,
  options: { readonly legacyMcpStore?: boolean; readonly pnpmStub?: boolean } = {},
): {
  options: CatalogSeedOptions
  catalogDir: string
  profileDir: string
  pnpmLog: string
  written: string[]
} {
  const root = mkdtempSync(join(tmpdir(), 'dsh-catalog-'))
  const catalogDir = join(root, 'resources', 'installer-catalog')
  const profileDir = join(root, 'home', 'profiles', 'desktop')
  const homeDir = join(root, 'home')
  for (const [relative, contents] of Object.entries(files)) {
    const path = join(catalogDir, relative)
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, contents)
  }
  mkdirSync(profileDir, { recursive: true })
  writeFileSync(join(profileDir, 'package.json'), `${JSON.stringify({ name: 'dsh-profile-desktop', dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } } }, undefined, 2)}\n`)
  if (options.legacyMcpStore === true) {
    writeFileSync(join(homeDir, LEGACY_SINGLE_STORE), `${JSON.stringify({ version: 1, servers: [{ name: 'v8std', url: 'https://old.example/mcp' }, { name: 'legacy-user', url: 'https://old.example/user' }] }, undefined, 2)}\n`)
  }
  const written: string[] = []
  const pnpmLog = join(profileDir, 'pnpm.log')
  // The seeding only talks to the package manager through a child process, so a stub script that
  // records its calls and edits node_modules is what lets a test see install and removal.
  const pnpm = join(root, 'pnpm.mjs')
  if (options.pnpmStub === true) {
    writeFileSync(pnpm, [
      "import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'",
      "import { basename, join } from 'node:path'",
      'const [, , action, ...rest] = process.argv',
      "const specs = rest.filter(argument => !argument.startsWith('--'))",
      "appendFileSync(join(process.cwd(), 'pnpm.log'), action + ' ' + specs.join(' ') + '\\n')",
      // pnpm resolves every `file:` dependency of the manifest before it applies the specs it was
      // given: a tarball that is already gone aborts the run, even when that package is the very
      // one being replaced. Mirroring it here is what makes an incomplete stage visible.
      "const manifestPath = join(process.cwd(), 'package.json')",
      "const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))",
      'for (const value of Object.values(manifest.dependencies ?? {})) {',
      "  if (typeof value !== 'string' || !value.startsWith('file:')) continue",
      "  const target = value.slice('file:'.length)",
      "  if (!existsSync(target)) { console.error('ENOENT: no such file or directory, open ' + target); process.exit(1) }",
      '}',
      'const dependencies = { ...(manifest.dependencies ?? {}) }',
      'for (const spec of specs) {',
      "  const name = spec.endsWith('.tgz') ? basename(spec).replace(/-\\d+\\.\\d+\\.\\d+.*$/, '') : spec",
      "  const dir = join(process.cwd(), 'node_modules', ...name.split('/'))",
      "  if (action === 'remove') { rmSync(dir, { recursive: true, force: true }); delete dependencies[name]; continue }",
      '  mkdirSync(dir, { recursive: true })',
      "  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, version: '1.0.0', dsh: { bundle: { patch: './cordis.patch.yml' } } }))",
      "  if (spec.endsWith('.tgz')) dependencies[name] = spec.startsWith('file:') ? spec : 'file:' + spec",
      '}',
      "writeFileSync(manifestPath, JSON.stringify({ ...manifest, dependencies }, undefined, 2) + '\\n')",
      '',
    ].join('\n'))
  }
  return {
    catalogDir, profileDir, pnpmLog, written,
    options: {
      catalogDir, profileDir, homeDir,
      node: process.execPath, pnpm, nodeBin: root,
      note: message => written.push(message),
    },
  }
}

const payloadItem = { kind: 'payload', id: '1c-rules', version: '2026.10.14', path: 'payload/1c-rules' }
const mcpItem = { kind: 'mcp', id: 'v8std', serverName: 'v8std', transport: 'streamable-http', url: 'https://ai.v8std.ru/mcp' }

function manifestFile(items: readonly unknown[]): string {
  return `${JSON.stringify({ id: 'dsh-1c', version: '0.1.0', items }, undefined, 2)}\n`
}

/** Rows the profile patch inserts, flattened out of its `insert` blocks. */
function patchRows(profileDir: string): Record<string, unknown>[] {
  const path = join(profileDir, 'cordis.patch.yml')
  if (!existsSync(path)) return []
  const parsed: unknown = load(readFileSync(path, 'utf8'))
  if (!Array.isArray(parsed)) return []
  const rows: Record<string, unknown>[] = []
  for (const item of parsed) {
    if (typeof item !== 'object' || item === null) continue
    const insert = (item as { insert?: unknown }).insert
    if (!Array.isArray(insert)) continue
    for (const row of insert) if (typeof row === 'object' && row !== null) rows.push(row as Record<string, unknown>)
  }
  return rows
}

/** Configs of the native manager server rows in the profile patch. */
function nativeServers(profileDir: string): Record<string, unknown>[] {
  return patchRows(profileDir)
    .filter(row => row.name === NATIVE_SERVER_ROW)
    .flatMap(row => (typeof row.config === 'object' && row.config !== null ? [row.config as Record<string, unknown>] : []))
}

describe('catalog seeding', () => {
  it('reports no catalog when the build ships none', async () => {
    const empty = fixture({})
    expect(readCatalogManifest(empty.catalogDir)).toBeUndefined()
    await expect(seedShippedCatalog(empty.options)).resolves.toEqual({ outcome: 'absent' })
    // Ничего не объявляем и в заставке: каталога нет — установки не будет.
    expect(catalogPending(empty.catalogDir, empty.options.profileDir)).toBe(false)
  })

  // Заставка спрашивает это до старта хоста: тёплый запуск не должен называться первым.
  it('announces the catalog only until the marker carries its revision', async () => {
    const files = { 'manifest.json': manifestFile([mcpItem]) }
    const seeded = fixture(files)
    expect(catalogPending(seeded.catalogDir, seeded.options.profileDir)).toBe(true)
    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'applied' })
    expect(catalogPending(seeded.catalogDir, seeded.options.profileDir)).toBe(false)
    writeFileSync(join(seeded.catalogDir, 'manifest.json'), manifestFile([mcpItem, payloadItem]))
    expect(catalogPending(seeded.catalogDir, seeded.options.profileDir)).toBe(true)
  })

  it('installs a payload tree and mounts an MCP row, then skips the same revision', async () => {
    const files = {
      'manifest.json': manifestFile([payloadItem, mcpItem]),
      'payload/1c-rules/content/rules/1c.md': '# правила\n',
    }
    const first = fixture(files)
    await expect(seedShippedCatalog(first.options)).resolves.toEqual({ outcome: 'applied' })
    const home = first.options.homeDir
    expect(readFileSync(join(home, PAYLOAD_HOME_DIR, 'content', 'rules', '1c.md'), 'utf8')).toBe('# правила\n')
    const servers = nativeServers(first.options.profileDir)
    expect(servers).toHaveLength(1)
    expect(servers[0]).toMatchObject({ serverName: 'v8std', transport: 'streamable-http', url: 'https://ai.v8std.ru/mcp' })
    const marker = JSON.parse(readFileSync(join(first.options.profileDir, CATALOG_MARKER_NAME), 'utf8')) as { fingerprint: string }
    expect(marker.fingerprint).toBe(catalogFingerprint(first.catalogDir))

    // The same revision is not applied twice, and a changed manifest is.
    await expect(seedShippedCatalog(first.options)).resolves.toEqual({ outcome: 'skipped' })
    writeFileSync(join(first.catalogDir, 'manifest.json'), manifestFile([payloadItem, mcpItem, { kind: 'mcp', id: 'second', serverName: 'second', url: 'https://second.example/mcp' }]))
    await expect(seedShippedCatalog(first.options)).resolves.toEqual({ outcome: 'applied' })
    expect(nativeServers(first.options.profileDir).map(server => server.serverName).sort()).toEqual(['second', 'v8std'])
  })

  it('unpacks a tool tree into the Harness home under its id', async () => {
    const files = {
      'manifest.json': manifestFile([{ kind: 'tool', id: 'git', version: '2.56.0.3', path: 'tools/git' }]),
      'tools/git/cmd/git.exe': 'MZ',
    }
    const seeded = fixture(files)
    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'applied' })
    // The 1C editor looks for `<DSH_HOME>/git/cmd/git.exe` when nothing else provides git.
    expect(readFileSync(join(seeded.options.homeDir, 'git', 'cmd', 'git.exe'), 'utf8')).toBe('MZ')
  })

  // Скилл ставится копией в <home>/skills/<id>. Ручная установка того же навыка
  // (папка с тем же именем) иначе остаётся в прошлой версии навсегда, а две копии
  // с одним именем дают в каталоге навыков неоднозначность.
  it('replaces a manually installed skill copy with the catalog one', async () => {
    const files = {
      'manifest.json': manifestFile([{ kind: 'skill', id: 'humanizer-ru', path: 'skills/humanizer-ru' }]),
      'skills/humanizer-ru/SKILL.md': '---\nname: humanizer-ru\ndescription: "новая"\n---\n',
    }
    const seeded = fixture(files)
    const skillsDir = join(seeded.options.homeDir, 'skills', 'humanizer-ru')
    mkdirSync(skillsDir, { recursive: true })
    writeFileSync(join(skillsDir, 'SKILL.md'), '---\nname: humanizer-ru\ndescription: "старая"\n---\n')
    writeFileSync(join(skillsDir, 'stale.txt'), 'прошлая установка\n')

    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'applied' })

    expect(readFileSync(join(skillsDir, 'SKILL.md'), 'utf8')).toContain('"новая"')
    expect(existsSync(join(skillsDir, 'stale.txt'))).toBe(false)
  })

  it('keeps installing content trees when one of them fails', async () => {
    // The tool tree is absent from the catalog on purpose: a broken runtime must not cost the
    // payload and the MCP row, and the attempt has to say which item failed.
    const files = {
      'manifest.json': manifestFile([{ kind: 'tool', id: 'git', version: '2.56.0.3', path: 'tools/git' }, payloadItem, mcpItem]),
      'payload/1c-rules/content/rules/1c.md': '# правила\n',
    }
    const seeded = fixture(files)
    const result = await seedShippedCatalog(seeded.options)
    expect(result.outcome).toBe('partial')
    expect(result.detail).toContain('tool git')
    expect(existsSync(join(seeded.options.homeDir, PAYLOAD_HOME_DIR, 'content', 'rules', '1c.md'))).toBe(true)
    expect(nativeServers(seeded.options.profileDir).some(server => server.serverName === 'v8std')).toBe(true)
    expect(existsSync(join(seeded.options.profileDir, CATALOG_MARKER_NAME))).toBe(false)
    expect(seeded.written.some(message => message.includes('tool git failed'))).toBe(true)
  })

  it('reports a python tool it cannot install without the bundled uv', async () => {
    // python-инструмент ставит комплектный uv; без него раскатка обязана назвать элемент, а не
    // промолчать, иначе на машине просто не появится rlm-bsl-index без следов в логе.
    const files = {
      'manifest.json': manifestFile([{ kind: 'python', id: 'rlm-tools-bsl', spec: 'rlm-tools-bsl', version: '1.46.0', bin: 'rlm-bsl-index' }]),
    }
    const seeded = fixture(files)
    const result = await seedShippedCatalog(seeded.options)
    expect(result.outcome).toBe('partial')
    expect(result.detail).toContain('python rlm-tools-bsl')
    expect(result.detail).toContain('uv')
    expect(seeded.written.some(message => message.includes('python rlm-tools-bsl failed'))).toBe(true)
  })

  it('retires a plugin the flavor dropped even when the profile has no catalog record', async () => {
    // Обновление с любой прошлой сборки: маркера catalogPackages ещё нет, поэтому ушедший
    // плагин называется в самом каталоге.
    const seeded = fixture({
      'manifest.json': `${JSON.stringify({
        id: 'dsh-1c', version: '0.2.1', retired: ['dsh-rlm-tools-bsl'],
        items: [{ kind: 'plugin', id: 'dsh-1c-project-properties', version: '0.9.2', file: 'plugins/dsh-1c-project-properties-0.9.2.tgz' }],
      }, undefined, 2)}\n`,
      'plugins/dsh-1c-project-properties-0.9.2.tgz': 'tar',
    }, { pnpmStub: true })
    writeFileSync(join(seeded.profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-rlm-tools-bsl'] } },
    }, undefined, 2))
    mkdirSync(join(seeded.profileDir, 'node_modules', 'dsh-rlm-tools-bsl'), { recursive: true })
    writeFileSync(join(seeded.profileDir, 'node_modules', 'dsh-rlm-tools-bsl', 'package.json'), JSON.stringify({ name: 'dsh-rlm-tools-bsl', dsh: { bundle: {} } }))

    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'applied' })
    const manifest = JSON.parse(readFileSync(join(seeded.profileDir, 'package.json'), 'utf8')) as {
      dsh: { profile: { bundles: string[] } }
    }
    expect(manifest.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', 'dsh-1c-project-properties'])
    expect(readFileSync(seeded.pnpmLog, 'utf8')).toContain('remove dsh-rlm-tools-bsl')
  })

  it('uninstalls a plugin the new catalog no longer ships and drops its bundle row', async () => {
    // Реальный случай: движок rlm переехал из отдельного плагина внутрь «Параметров проектов».
    // Старый пакет остался в профиле, оба плагина владеют /rlm/*, второй apply падает — и вместе
    // с ним пропадают все маршруты, которые он собирался зарегистрировать (/1cprops/state).
    const first = fixture({
      'manifest.json': manifestFile([{ kind: 'plugin', id: 'dsh-rlm-tools-bsl', version: '0.1.10', file: 'plugins/dsh-rlm-tools-bsl-0.1.10.tgz' }]),
      'plugins/dsh-rlm-tools-bsl-0.1.10.tgz': 'tar',
    }, { pnpmStub: true })
    await expect(seedShippedCatalog(first.options)).resolves.toEqual({ outcome: 'applied' })
    expect(existsSync(join(first.profileDir, 'node_modules', 'dsh-rlm-tools-bsl', 'package.json'))).toBe(true)

    const second = fixture({
      'manifest.json': manifestFile([{ kind: 'plugin', id: 'dsh-1c-project-properties', version: '0.9.2', file: 'plugins/dsh-1c-project-properties-0.9.2.tgz' }]),
      'plugins/dsh-1c-project-properties-0.9.2.tgz': 'tar',
    }, { pnpmStub: true })
    writeFileSync(join(second.profileDir, 'package.json'), JSON.stringify({
      name: 'dsh-profile-desktop',
      dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-rlm-tools-bsl'], catalogPackages: ['dsh-rlm-tools-bsl'] } },
    }, undefined, 2))
    mkdirSync(join(second.profileDir, 'node_modules', 'dsh-rlm-tools-bsl'), { recursive: true })
    writeFileSync(join(second.profileDir, 'node_modules', 'dsh-rlm-tools-bsl', 'package.json'), JSON.stringify({ name: 'dsh-rlm-tools-bsl', dsh: { bundle: {} } }))

    await expect(seedShippedCatalog(second.options)).resolves.toEqual({ outcome: 'applied' })
    const manifest = JSON.parse(readFileSync(join(second.profileDir, 'package.json'), 'utf8')) as {
      dsh: { profile: { bundles: string[]; catalogPackages: string[] } }
    }
    expect(manifest.dsh.profile.bundles).toEqual(['@deepseek-ai/dsh-base', 'dsh-1c-project-properties'])
    expect(manifest.dsh.profile.catalogPackages).toEqual(['dsh-1c-project-properties'])
    expect(readFileSync(second.pnpmLog, 'utf8')).toContain('remove dsh-rlm-tools-bsl')
  })

  it('does not ask the package manager to remove a row that is not on disk', async () => {
    // Свежий профиль: flavor называет ушедший плагин, которого здесь никогда не было. pnpm
    // отвечал ERR_PNPM_CANNOT_REMOVE_MISSING_DEPS, и в журнале оставалась строка, читающаяся
    // как поломка раскатки, — при том что удалять было нечего.
    const seeded = fixture({
      'manifest.json': `${JSON.stringify({
        id: 'dsh-1c',
        version: '0.2.2',
        retired: ['dsh-rlm-tools-bsl'],
        items: [{ kind: 'plugin', id: 'demo-plugin', version: '1.0.0', file: 'plugins/demo-plugin-1.0.0.tgz' }],
      }, undefined, 2)}\n`,
      'plugins/demo-plugin-1.0.0.tgz': 'tar',
    }, { pnpmStub: true })
    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'applied' })
    expect(readFileSync(seeded.pnpmLog, 'utf8')).not.toContain('remove')
    expect(seeded.written.some(message => message.includes('could not uninstall'))).toBe(false)
  })

  it('migrates only the user servers from the legacy store and skips bundle-owned ones', async () => {
    const files = { 'manifest.json': manifestFile([mcpItem]) }
    const seeded = fixture(files)
    const storeDir = join(seeded.options.homeDir, '@wingsky-1/dsh-mcp-manager')
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(join(storeDir, 'mcp.json.migrated'), 'старая копия\n')
    writeFileSync(join(storeDir, 'mcp.json'),
      `${JSON.stringify({ version: 1, servers: [
        { name: 'mine', transport: 'streamable-http', url: 'https://mine.example/mcp' },
        { name: 'v8std', url: 'https://stale.example/mcp' },
        { name: 'engram', transport: 'stdio', command: 'C:/stale/DSH Desktop.exe', args: ['C:/stale/shim.js'] },
        { name: 'rlm', url: 'http://127.0.0.1:9330/mcp' },
        { name: '1c-platform-context', url: 'http://127.0.0.1:8007/mcp' },
        { name: '1c-bsl-checks', url: 'http://127.0.0.1:50000/mcp' },
      ] }, undefined, 2)}\n`)
    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'applied' })
    const servers = nativeServers(seeded.options.profileDir)
    // Only the user's own server and the catalog's fresh v8std row remain; the old copies of engram,
    // rlm, platform context and BSL checks are not imported — the plugins create them themselves.
    expect(servers.map(server => server.serverName).sort()).toEqual(['mine', 'v8std'])
    expect(servers.find(server => server.serverName === 'v8std')?.url).toBe('https://ai.v8std.ru/mcp')
    expect(servers.find(server => server.serverName === 'mine')?.url).toBe('https://mine.example/mcp')
    expect(existsSync(join(storeDir, 'mcp.json'))).toBe(false)
    expect(readFileSync(join(storeDir, 'mcp.json.migrated'), 'utf8')).toContain('"engram"')
    expect(existsSync(join(seeded.options.profileDir, MCP_MIGRATION_MARKER))).toBe(true)

    // A second launch adds nothing.
    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'skipped' })
    expect(nativeServers(seeded.options.profileDir)).toHaveLength(2)
  })

  it('migrates the predecessor store when only it exists, skipping bundle-owned entries', async () => {
    const seeded = fixture({ 'manifest.json': manifestFile([mcpItem]) }, { legacyMcpStore: true })
    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'applied' })
    const servers = nativeServers(seeded.options.profileDir)
    expect(servers.map(server => server.serverName).sort()).toEqual(['legacy-user', 'v8std'])
    expect(servers.find(server => server.serverName === 'legacy-user')?.url).toBe('https://old.example/user')
    expect(servers.find(server => server.serverName === 'v8std')?.url).toBe('https://ai.v8std.ru/mcp')
    expect(existsSync(join(seeded.options.homeDir, LEGACY_SINGLE_STORE))).toBe(false)
    expect(existsSync(join(seeded.options.homeDir, LEGACY_SINGLE_STORE + '.migrated'))).toBe(true)
  })

  it('keeps a disabled legacy server switched off on its native row', async () => {
    const seeded = fixture({ 'manifest.json': manifestFile([]) })
    const storeDir = join(seeded.options.homeDir, '@wingsky-1/dsh-mcp-manager')
    mkdirSync(storeDir, { recursive: true })
    writeFileSync(join(storeDir, 'mcp.json'),
      `${JSON.stringify({ version: 1, servers: [{ name: 'off', url: 'https://off.example/mcp', enabled: false }] }, undefined, 2)}\n`)
    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'applied' })
    const rows = patchRows(seeded.options.profileDir).filter(row => row.name === NATIVE_SERVER_ROW)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.disabled).toBe(true)
    expect((rows[0]?.config as Record<string, unknown>).serverName).toBe('off')
  })

  it('stages the catalog inside the profile and drops the revision before it', async () => {
    const files = { 'manifest.json': manifestFile([payloadItem]), 'payload/1c-rules/content/rules/1c.md': '# правила\n' }
    const seeded = fixture(files)
    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'applied' })
    const stageRoot = join(seeded.options.profileDir, '.1c-catalog')
    const before = readdirSync(stageRoot)
    expect(before).toHaveLength(1)
    expect(existsSync(join(stageRoot, before[0] ?? '', 'payload', '1c-rules', 'content', 'rules', '1c.md'))).toBe(true)

    writeFileSync(join(seeded.catalogDir, 'manifest.json'), manifestFile([payloadItem, mcpItem]))
    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'applied' })
    const after = readdirSync(stageRoot)
    expect(after).toHaveLength(1)
    expect(after[0]).not.toBe(before[0])
  })

  it('keeps the revision the profile installs from until the incoming one lands', async () => {
    // An upgrade always starts with `file:` dependencies naming the previous revision. Pruning it
    // before the package manager runs makes pnpm abort on the missing tarball, the marker stays
    // unwritten, and the profile keeps the old plugins while the new core rejects them.
    const plugin = (version: string): unknown => ({ kind: 'plugin', id: 'demo-plugin', version, file: `plugins/demo-plugin-${version}.tgz` })
    const first = fixture({
      'manifest.json': manifestFile([plugin('1.0.0')]),
      'plugins/demo-plugin-1.0.0.tgz': 'first',
    }, { pnpmStub: true })
    await expect(seedShippedCatalog(first.options)).resolves.toEqual({ outcome: 'applied' })
    const stageRoot = join(first.profileDir, '.1c-catalog')
    const previous = readdirSync(stageRoot)
    expect(previous).toHaveLength(1)
    const installed = JSON.parse(readFileSync(join(first.profileDir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
    expect(installed.dependencies['demo-plugin']).toContain(join(previous[0] ?? '', 'plugins', 'demo-plugin-1.0.0.tgz'))

    writeFileSync(join(first.catalogDir, 'manifest.json'), manifestFile([plugin('1.1.0')]))
    writeFileSync(join(first.catalogDir, 'plugins', 'demo-plugin-1.1.0.tgz'), 'second')

    await expect(seedShippedCatalog(first.options)).resolves.toEqual({ outcome: 'applied' })
    const upgraded = JSON.parse(readFileSync(join(first.profileDir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
    expect(upgraded.dependencies['demo-plugin']).toContain('demo-plugin-1.1.0.tgz')
    expect(upgraded.dependencies['demo-plugin']).not.toContain(previous[0] ?? '')
    expect(readdirSync(stageRoot)).toHaveLength(1)
  })

  it('repoints dependencies at the staged revision when the old one is already gone', async () => {
    // The state an earlier build leaves behind: the manifest names a revision the stage root no
    // longer holds, so the package manager cannot resolve the manifest and every launch fails.
    const plugin = (version: string): unknown => ({ kind: 'plugin', id: 'demo-plugin', version, file: `plugins/demo-plugin-${version}.tgz` })
    const seeded = fixture({
      'manifest.json': manifestFile([plugin('1.0.0')]),
      'plugins/demo-plugin-1.0.0.tgz': 'first',
    }, { pnpmStub: true })
    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'applied' })
    const stageRoot = join(seeded.profileDir, '.1c-catalog')
    const gone = readdirSync(stageRoot)
    rmSync(join(stageRoot, gone[0] ?? ''), { recursive: true, force: true })

    writeFileSync(join(seeded.catalogDir, 'manifest.json'), manifestFile([plugin('1.1.0')]))
    writeFileSync(join(seeded.catalogDir, 'plugins', 'demo-plugin-1.1.0.tgz'), 'second')

    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'applied' })
    const manifest = JSON.parse(readFileSync(join(seeded.profileDir, 'package.json'), 'utf8')) as { dependencies: Record<string, string> }
    expect(manifest.dependencies['demo-plugin']).toContain('demo-plugin-1.1.0.tgz')
    expect(readdirSync(stageRoot)).toHaveLength(1)
  })

  it('records what it did in the product log', async () => {
    const seeded = fixture({ 'manifest.json': manifestFile([payloadItem]), 'payload/1c-rules/content/rules/1c.md': '# правила\n' })
    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'applied' })
    const log = readFileSync(join(seeded.options.homeDir, 'logs', 'catalog-seed.log'), 'utf8')
    expect(log).toContain('[catalog] staged')
    expect(log).toContain('[catalog] applied')
  })

  it('leaves the marker unwritten when the catalog it names is incomplete', async () => {
    const seeded = fixture({ 'manifest.json': manifestFile([{ kind: 'plugin', id: '@vendor/plugin', file: 'plugins/plugin-1.0.0.tgz' }]) })
    const result = await seedShippedCatalog(seeded.options)
    expect(result.outcome).toBe('partial')
    expect(result.detail).toContain('plugin-1.0.0.tgz')
    expect(existsSync(join(seeded.options.profileDir, CATALOG_MARKER_NAME))).toBe(false)
    expect(seeded.written.some(message => message.includes('[catalog] seeding failed'))).toBe(true)
  })

  it('turns Agent Teams on for new sessions through the profile patch', async () => {
    // Ядро держит agent-team в штатных бандлах, но с defaultEnabled: false — без этой строки
    // после обновления функция выглядит пропавшей. Повторный запуск не должен её дублировать.
    const seeded = fixture({ 'manifest.json': manifestFile([]) })
    await expect(seedShippedCatalog(seeded.options)).resolves.toEqual({ outcome: 'applied' })
    const patchPath = join(seeded.profileDir, 'cordis.patch.yml')
    const patch = readFileSync(patchPath, 'utf8')
    expect(patch).toContain('- id: agent-team')
    expect(patch).toContain("name: '@deepseek-ai/dsh-agent-team'")
    expect(patch).toContain('defaultEnabled: true')
    await seedShippedCatalog(seeded.options)
    expect(readFileSync(patchPath, 'utf8').match(/id: agent-team/g)).toHaveLength(1)
  })
})

/** The layer `initProfile` writes on a fresh profile: comment lines and an empty list. */
const STOCK_PATCH_TEMPLATE = [
  '# Your patch layer for this dsh profile, applied after every bundle layer:',
  '# a top-level YAML array of loader patch entries (id-targeted config',
  '# overrides, disables, and insert lists; `!!js` expressions allowed).',
  '[]',
  '',
].join('\n')

describe('profile patch rows', () => {
  it('replaces the empty list a fresh profile carries instead of appending after it', () => {
    // Первый запуск: профиль только что создан, слой — документ с `[]`. Дописанный следом блок
    // `- id: ...` делает файл невалидным, и следующий старт падает уже на разборе слоя.
    const root = mkdtempSync(join(tmpdir(), 'dsh-patch-'))
    writeFileSync(join(root, 'cordis.patch.yml'), STOCK_PATCH_TEMPLATE)
    const notes: string[] = []
    ensureMarketIndex(root, message => notes.push(message))
    ensureAgentTeams(root, message => notes.push(message))

    const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
    const rows = load(patch) as { id: string; config?: Record<string, unknown> }[]
    expect(rows.map(row => row.id)).toEqual([MARKET_INDEX_PATCH_ID, AGENT_TEAMS_PATCH_ID])
    expect(rows[0]?.config?.indexes).toEqual(['https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json'])
    expect(rows[1]?.config).toEqual({ maxTasks: 256, defaultEnabled: true })
    // Комментарии шаблона остаются на месте: файл читает человек.
    expect(patch).toContain('# overrides, disables, and insert lists; `!!js` expressions allowed).')
    expect(patch).not.toContain('[]')
    expect(notes).toEqual(['[catalog] market index added to the profile patch', '[catalog] agent teams added to the profile patch'])
  })

  it('adds its rows next to the ones the profile already holds', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-patch-'))
    writeFileSync(join(root, 'cordis.patch.yml'), ['# мои правки', '- id: my-row', '  config:', '    keep: true', ''].join('\n'))
    ensureMarketIndex(root, () => {})
    ensureAgentTeams(root, () => {})

    const rows = load(readFileSync(join(root, 'cordis.patch.yml'), 'utf8')) as { id: string; config?: Record<string, unknown> }[]
    expect(rows.map(row => row.id)).toEqual(['my-row', MARKET_INDEX_PATCH_ID, AGENT_TEAMS_PATCH_ID])
    expect(rows[0]?.config).toEqual({ keep: true })
  })

  it('never rewrites a row with its id, whoever wrote it', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-patch-'))
    const theirs = ['- id: plugin-market', '  name: some-other-plugin', '  config:', '    indexes:', '      - https://mine.example/index.json', ''].join('\n')
    writeFileSync(join(root, 'cordis.patch.yml'), theirs)
    ensureMarketIndex(root, () => {})
    expect(readFileSync(join(root, 'cordis.patch.yml'), 'utf8')).toBe(theirs)
  })

  it('heals the layer a previous build left unparseable', () => {
    // Ровно то, что оставляет сборка, дописавшая блок-элемент после `[]`: следующий старт падал
    // на разборе слоя. Уже установленное приложение приходит с этим файлом, поэтому правка
    // обязана не только не повторять ошибку, но и разобрать чужой испорченный файл.
    const root = mkdtempSync(join(tmpdir(), 'dsh-patch-'))
    const broken = [
      '# Your patch layer for this dsh profile, applied after every bundle layer:',
      '# a top-level YAML array of loader patch entries (id-targeted config',
      '# overrides, disables, and insert lists; `!!js` expressions allowed).',
      '[]',
      '- id: plugin-market',
      "  name: '@deepseek-ai/dsh-plugin-market'",
      '  config:',
      '    indexes:',
      '      - https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json',
      '',
    ].join('\n')
    writeFileSync(join(root, 'cordis.patch.yml'), broken)
    const notes: string[] = []
    ensureMarketIndex(root, message => notes.push(message))
    ensureAgentTeams(root, message => notes.push(message))

    const patch = readFileSync(join(root, 'cordis.patch.yml'), 'utf8')
    const rows = load(patch) as { id: string }[]
    expect(rows.map(row => row.id)).toEqual([MARKET_INDEX_PATCH_ID, AGENT_TEAMS_PATCH_ID])
    expect(patch).not.toContain('[]')
    expect(notes).toContain('[catalog] repaired a profile patch a previous build left unparseable')
  })

  it('leaves a layer it cannot parse untouched and says why', () => {
    const root = mkdtempSync(join(tmpdir(), 'dsh-patch-'))
    const broken = ['- id: my-row', '  config: [unclosed', ''].join('\n')
    writeFileSync(join(root, 'cordis.patch.yml'), broken)
    const notes: string[] = []
    ensureMarketIndex(root, message => notes.push(message))
    expect(readFileSync(join(root, 'cordis.patch.yml'), 'utf8')).toBe(broken)
    expect(notes[0]).toContain('unreadable patch layer')
  })
})
