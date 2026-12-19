import { resolveTargetDevice } from '../../../utils/resolve-device.js'
import { createDefaultHttpTraceDeps, HttpTraceManager } from './manager.js'

export { createDefaultHttpTraceDeps, HttpTraceManager } from './manager.js'
export type { HttpTraceManagerDeps, StartHttpTraceResult } from './manager.js'
export { HttpTraceSession, matchesHostFilters, parseInstrumentationLine } from './session.js'
export {
  createEphemeralCa,
  createOrLoadPersistentCa,
  computeSpkiSha256Base64,
  isOpensslAvailable,
  resolvePersistentCaDir
} from './ca.js'
export { startEmbeddedHttpProxy } from './proxy.js'
export { isSensitiveHeader, isSensitiveKey, redactHeaders, redactInlineSecrets, redactUrl, sanitizeBody } from './redact.js'
export { buildSetupGuidance, buildTraceLimitations } from './setup.js'

export const httpTraces = new HttpTraceManager(
  createDefaultHttpTraceDeps(async (platform, deviceId, appId) => {
    const resolved = await resolveTargetDevice({ platform, deviceId, appId })
    return {
      id: resolved.id,
      platform: resolved.platform === 'ios' ? 'ios' : 'android',
      simulator: Boolean(resolved.simulator)
    }
  })
)
