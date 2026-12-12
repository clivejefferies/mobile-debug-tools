import { randomUUID } from 'node:crypto'
import { mkdtempSync, promises as fs } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function createPrivateLogFiles(platform: 'android' | 'ios') {
  let directory: string | undefined
  return {
    allocate() {
      directory ??= mkdtempSync(join(tmpdir(), `mobile-debug-${platform}-logs-`))
      return join(directory, `${randomUUID()}.ndjson`)
    },
    async cleanup() {
      if (!directory) return
      await fs.rmdir(directory).catch(() => undefined)
      directory = undefined
    }
  }
}
