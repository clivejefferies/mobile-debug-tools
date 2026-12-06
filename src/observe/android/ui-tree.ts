import { XMLParser, XMLValidator } from "fast-xml-parser"
import { GetUITreeResponse, UIElement } from "../../types.js"
import { getAdbCmd, execAdb, getObservedAndroidDeviceMetadata, getDeviceInfo, delay, getScreenResolution, traverseNode } from "../../utils/android/utils.js"
import { deriveSnapshotMetadata } from "../snapshot-metadata.js"
import { remainingBudget, rethrowBudgetExpired } from '../../utils/operation-budget.js'
import { createObservationMeasurement } from '../performance-metrics.js'
import { getAdbTimeout } from '../../utils/android/commands.js'

// ADB shell stdout may be a socket. The pipe gives uiautomator a writable
// file descriptor without creating a file that can outlive a failed read.
const dumpCommand = 'uiautomator dump /proc/self/fd/1 | cat'
const hierarchyEnd = '</hierarchy>'

export async function collectGetUITree(deviceId?: string): Promise<GetUITreeResponse> {
  const measurement = createObservationMeasurement('android')
  let metadata
  try {
    metadata = await measurement.timed('metadata_ms', () => getObservedAndroidDeviceMetadata("", deviceId))
  } catch (error) {
    measurement.setOutcome('unavailable')
    measurement.finish()
    throw error
  }
  const deviceInfo = getDeviceInfo(deviceId || 'default', metadata)

  try {
    // Overlap screen-resolution lookup with Attempt 1 of uiautomator dump
    const resolutionPromise = measurement.timed('resolution_ms', () => getScreenResolution(deviceId))
    // Observe early rejection if readAndroidTree rejects or settles first; await below still surfaces any error.
    resolutionPromise.catch(() => undefined)
    const xmlContent = await readAndroidTree(deviceId, measurement, resolutionPromise)
    const resolution = await resolutionPromise
    if (resolution.width === 0 && resolution.height === 0) {
      throw new Error("Failed to get screen resolution. Is the device connected and authorized?");
    }
    const parser = new XMLParser({
      ignoreAttributes: false,
      attributeNamePrefix: "@_"
    });
    const result = await measurement.timed('parse_ms', async () => parser.parse(xmlContent));

    const elements: UIElement[] = [];

    // The root is usually hierarchy -> node
    if (result.hierarchy && result.hierarchy.node) {
      // If the root is an array (unlikely for root, but good to be safe) or single object
      if (Array.isArray(result.hierarchy.node)) {
        result.hierarchy.node.forEach((n: Parameters<typeof traverseNode>[0]) => traverseNode(n, elements));
      } else {
        traverseNode(result.hierarchy.node, elements);
      }
    }

    const snapshotMetadata = deriveSnapshotMetadata(`android:${deviceInfo.id}`, {
      screen: "",
      resolution,
      elements
    }, 'ui_tree')

    measurement.setOutcome('observed')
    const response = measurement.bindObservation({
      device: deviceInfo,
      screen: "",
      resolution,
      elements,
      ...snapshotMetadata
    })
    measurement.finish()
    return response
  } catch (e) {
    rethrowBudgetExpired(e)
    const errorMessage = `Failed to get UI tree. ADB Path: '${getAdbCmd()}'. Error: ${e instanceof Error ? e.message : String(e)}`;
    console.error(errorMessage);
    const snapshotMetadata = deriveSnapshotMetadata(`android:${deviceInfo.id}`, null, 'ui_tree')
    measurement.setOutcome('unavailable')
    measurement.finish()
    return {
      device: deviceInfo,
      screen: "",
      resolution: { width: 0, height: 0 },
      elements: [],
      ...snapshotMetadata,
      error: errorMessage
    };
  }
}

async function readAndroidTree(
  deviceId: string | undefined,
  measurement: ReturnType<typeof createObservationMeasurement>,
  resolutionPromise: Promise<{ width: number; height: number }>
) {
  // Retry Logic
  let xmlContent = '';
  let attempts = 0;
  const maxAttempts = 3;

  while (attempts < maxAttempts) {
    remainingBudget()
    attempts++;
    try {
      // The first read starts immediately so it remains fresh for in-place UI changes.
      // Delay only a retry after a failed or invalid acquisition, once resolution is confirmed.
      if (attempts > 1) {
        const res = await resolutionPromise
        if (res.width === 0 && res.height === 0) {
          throw new Error("Failed to get screen resolution. Is the device connected and authorized?")
        }
        await measurement.timed('observation_wait_ms', () => delay(Math.min(remainingBudget(300 + (attempts * 100)), 300 + (attempts * 100))));
      }
      remainingBudget()

      xmlContent = await measurement.physicalRead(async () => {
        const output = await execAdb(['shell', dumpCommand], deviceId, { timeout: getAdbTimeout(['uiautomator', 'dump']) })
        // uiautomator prints its status after the XML and can return zero on failure.
        const end = output.lastIndexOf(hierarchyEnd)
        const content = end < 0 ? '' : output.slice(0, end + hierarchyEnd.length)
        if (!content || XMLValidator.validate(content) !== true) throw new Error('Empty or invalid UI dump')
        return content
      })
      break
    } catch (e) {
      rethrowBudgetExpired(e)
      if (e instanceof Error && e.message.startsWith('Failed to get screen resolution.')) throw e
      console.error(`Attempt ${attempts} failed: ${e}`);
    }

    if (attempts === maxAttempts) {
      throw new Error(`Failed to retrieve valid UI dump after ${maxAttempts} attempts.`);
    }
  }

  return xmlContent
}
