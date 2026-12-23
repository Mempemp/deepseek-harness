import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { desktopNodeEnvironment } from '../src/node-environment.ts'

const scratch: string[] = []

function scratchHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-node-env-'))
  scratch.push(dir)
  return dir
}

afterEach(() => {
  for (const dir of scratch.splice(0)) rmSync(dir, { recursive: true, force: true })
})

it('keeps private Desktop launchers out of the Host environment inherited by PTC', () => {
  const home = scratchHome()
  const environment = { PATH: '/user/bin', HOME: '/user', DSH_HOME: home }
  expect(desktopNodeEnvironment('/desktop/electron', undefined, environment)).toMatchObject({
    ...environment, ELECTRON_RUN_AS_NODE: '1',
  })
  expect(environment).toEqual({ PATH: '/user/bin', HOME: '/user', DSH_HOME: home })
})

it('provides private launchers only to package installation processes', () => {
  expect(desktopNodeEnvironment('/desktop/electron', '/desktop/bin', { PATH: '/user/bin', DSH_HOME: scratchHome() })).toMatchObject({
    ELECTRON_RUN_AS_NODE: '1',
    DSH_DESKTOP_NODE_EXECUTABLE: '/desktop/electron',
    PATH: `/desktop/bin${delimiter}/user/bin`,
  })
})

// Навык humanizer-ru в запасном пути зовёт `uvx ru-humanizer` по имени, а в PATH
// пользователя uv нет: каталог комплектного uv обязан быть виден хосту и его детям.
it('puts the bundled uv on the Host PATH once the catalog has unpacked it', () => {
  const home = scratchHome()
  mkdirSync(join(home, 'uv'), { recursive: true })
  expect(desktopNodeEnvironment('/desktop/electron', undefined, { PATH: '/user/bin', DSH_HOME: home }).PATH)
    .toBe(`${join(home, 'uv')}${delimiter}/user/bin`)
})

it('leaves the PATH alone while the catalog has not unpacked uv yet', () => {
  const home = scratchHome()
  expect(desktopNodeEnvironment('/desktop/electron', undefined, { PATH: '/user/bin', DSH_HOME: home }).PATH)
    .toBe('/user/bin')
})
