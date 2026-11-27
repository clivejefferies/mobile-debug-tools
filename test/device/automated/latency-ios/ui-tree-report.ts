import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { summarize } from '../latency/report.js'
import { summarizeAttempts, type Attempt, type TreeMetric } from '../latency/end-to-end-report.js'

export interface FixtureAttempt extends Attempt {
  started: number
  flow_ms?: number
  response_sent_ns?: string
  assertion_request_started_ns?: string
}

function metricsByStep(events: TreeMetric[]) {
  const steps = Map.groupBy(events, event =>
    `${event.consumer_step_id ?? event.step_id ?? 'unattributed'}/${event.consumer_purpose ?? event.purpose ?? 'unspecified'}`)
  return Object.fromEntries([...steps].map(([step, samples]) => {
    const durations = Map.groupBy(samples.filter(event => event.stage && event.elapsed_ms !== undefined), event => event.stage)
    const failed = samples.filter(event => event.success === false &&
      (event.type === 'physical_read_completed' || event.stage === 'parse_ms'))
    const percentile = (type: string) => summarize(samples.filter(event => event.type === type && event.elapsed_ms !== undefined).map(event => event.elapsed_ms!))
    return [step, {
      physical_tree_reads: samples.filter(event => event.type === 'physical_read_started').length,
      failed_tree_reads: new Set(failed.map(event => `${event.acquisition_id}/${event.attempt_index}`)).size,
      consumers: samples.filter(event => event.type === 'observation_consumer').length,
      tree_read_ms: percentile('physical_read_completed'),
      acquisition_ms: percentile('acquisition_completed'),
      stages_ms: Object.fromEntries([...durations].map(([stage, values]) => [stage, summarize(values.map(event => event.elapsed_ms!))])),
      target_resolution_ms: summarize(samples.flatMap(event => event.target_resolution_ms ?? [])),
      dispatch_ms: summarize(samples.flatMap(event => event.dispatch_ms ?? [])),
      verification_budget_ms: summarize(samples.flatMap(event => event.verification_budget_ms ?? [])),
      verification_elapsed_ms: summarize(samples.flatMap(event => event.verification_elapsed_ms ?? [])),
      verification_outcomes: Object.fromEntries([...Map.groupBy(samples.filter(event => event.verification_outcome), event => event.verification_outcome)].map(([key, values]) => [key, values.length]))
    }]
  }))
}

export function saveReport(prefix: string, smoke: boolean, networkOnly: boolean, metadata: object, attempts: FixtureAttempt[], fatal: string | undefined, finished: boolean) {
  const planned = (networkOnly ? 2 : 3) * (smoke ? 1 : 13)
  const passing = finished && !fatal && attempts.length === planned && attempts.every(attempt => attempt.warmup || attempt.success)
  const status = !finished ? 'in_progress' : passing ? (networkOnly ? 'partial' : 'pass') : 'fail'
  const cases = Object.entries(summarizeAttempts(attempts)).map(([name, summary]) => {
    const successful = attempts.filter(attempt => attempt.case === name && !attempt.warmup && attempt.success)
    const events = successful.flatMap(attempt => attempt.requests.flatMap(request => request.tree))
    return [name, { ...summary,
      flow_ms: summarize(successful.flatMap(attempt => attempt.flow_ms ?? [])),
      by_step_and_purpose: metricsByStep(events)
    }] as const
  })
  const reproduction = `IOS_LATENCY_DEVICE_ID=<isolated-booted-simulator> IOS_LATENCY_REPORT_PREFIX=/tmp/ios-ui-tree npx tsx test/device/automated/latency-ios/ui-tree-benchmark.ts${smoke ? ' --smoke' : ''}${networkOnly ? ' --network-only' : ''}`
  const timing = 'Round-trip time sums MCP requests. Flow time includes the intentional network delay and inter-request work. Setup and cleanup are outside these intervals. Nested stage timings can overlap.'
  mkdirSync(dirname(prefix), { recursive: true })
  writeFileSync(`${prefix}.json`, JSON.stringify({ status, fatal, smoke, performance_evidence: passing && !smoke,
    unrun_attempts: planned - attempts.length, static: networkOnly ? 'unmeasured' : undefined, physical_ios: 'unmeasured', metadata, reproduction, timing,
    cases: Object.fromEntries(cases), attempts: attempts.map(({ started: _, ...attempt }) => attempt)
  }, null, 2) + '\n')
  const rows = cases.map(([name, value]) =>
    `| ${name} | ${value.total_ms?.count ?? 0}/${value.attempts} | ${value.total_ms?.p50.toFixed(1) ?? '—'} | ${value.total_ms?.p95.toFixed(1) ?? '—'} | ${value.failures} | ${value.warmup_failures} |`)
  writeFileSync(`${prefix}.md`, `# iOS UI-tree ${smoke ? 'smoke' : 'baseline'}\n\nStatus: ${status}${fatal ? ` (${fatal})` : ''}. Unrun attempts: ${planned - attempts.length}. Physical iOS unmeasured.${networkOnly ? ' Static journey unmeasured.' : ''}\n\n| Case | Successful/measured | MCP p50 ms | MCP p95 ms | Failures | Warm-up failures |\n| --- | ---: | ---: | ---: | ---: | ---: |\n${rows.join('\n')}\n\n${timing}\n\nSee the companion JSON for provenance and individual acquisition, consumer and attempt records.\n`)
}
