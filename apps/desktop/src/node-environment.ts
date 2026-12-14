/** Electron Node-mode startup, with private shell launchers scoped to package installation. */

import { existsSync } from 'node:fs'
import { delimiter, join } from 'node:path'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

/**
 * Каталог комплектного `uv` в доме харнесса, если раскатка каталога его уже положила.
 *
 * Навык humanizer-ru в запасном пути зовёт `uvx ru-humanizer` по имени, а в PATH
 * пользователя uv нет: харнесс наследует PATH приложения. Без этого каталога
 * сканер навыка не запускается ни первым путём (`python3` в Windows тоже нет),
 * ни вторым, и редактура идёт без балла чистоты.
 * @param home - Дом харнесса (`DSH_HOME`).
 * @returns Каталог с `uv.exe`/`uvx.exe` или `undefined`, если раскатки ещё не было.
 */
function bundledToolBinDir(home: string): string | undefined {
  const dir = join(home, 'uv')
  return existsSync(dir) ? dir : undefined
}

/**
 * Select Electron's Node mode and the shell launcher used by package scripts.
 * @param executable - Electron executable running the application.
 * @param bin - Directory containing the node shell launcher.
 * @param environment - Caller environment preserved for plugin execution.
 * @returns Environment for a Node-mode child process.
 */
export function desktopNodeEnvironment(executable: string, bin: string | undefined, environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const home = environment.DSH_HOME ?? resolveDshHome()
  // Каталоги, которые агенту нужны как команды: launcher установки пакетов и
  // комплектный uv (его зовёт навык). Остальное живёт по абсолютным путям.
  const pathPrefix = [bin, bundledToolBinDir(home)].filter((dir): dir is string => dir !== undefined)
  return {
    ...environment,
    // Plugins resolve the Harness home from DSH_HOME. The desktop keeps it implicit, so a plugin
    // that reads the variable falls back to its own default — for engram that is the predecessor
    // product's home, and its MCP row lands where this build never looks.
    DSH_HOME: home,
    ELECTRON_RUN_AS_NODE: '1',
    ...(bin === undefined ? {} : { DSH_DESKTOP_NODE_EXECUTABLE: executable }),
    ...(pathPrefix.length === 0
      ? {}
      : { PATH: `${pathPrefix.join(delimiter)}${delimiter}${environment.PATH ?? ''}` }),
  }
}
