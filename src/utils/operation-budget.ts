import { checkDebuggerGuard } from '../debugger/guard.js'
import { AsyncLocalStorage } from 'node:async_hooks'

export type BudgetScope = 'operation' | 'wait_handler' | 'wait_attempt'
export interface OperationBudget { deadline: number; ownDeadline: number; scope: BudgetScope; dispatchStarted: boolean; parent?: OperationBudget }
const budgets = new AsyncLocalStorage<OperationBudget>()
export function hasFiniteBudget() { return Number.isFinite(budgets.getStore()?.deadline) }
export function isDispatchStarted() { return !!budgets.getStore()?.dispatchStarted }
export function isBudgetNodeExpired(budget?: OperationBudget) {
  return !!budget && Number.isFinite(budget.ownDeadline) && Math.floor(budget.ownDeadline - performance.now()) <= 0
}
export function hasExpiredBudget(budget = budgets.getStore()) {
  for (let current = budget; current; current = current.parent) {
    if (isBudgetNodeExpired(current)) return true
  }
  return false
}
export function hasExpiredOperationBudget(budget = budgets.getStore()) {
  for (let current = budget; current; current = current.parent) {
    if (current.scope === 'operation' && isBudgetNodeExpired(current)) return true
  }
  return false
}
export function hasExpiredWaitHandlerBudget(budget = budgets.getStore()) {
  for (let current = budget; current; current = current.parent) {
    if (current.scope === 'wait_handler' && isBudgetNodeExpired(current)) return true
  }
  return false
}
export function isParentBudgetExpired() {
  return hasExpiredBudget(budgets.getStore()?.parent)
}
export function isBudgetExpired(error?: unknown) {
  if (error instanceof Error && error.message === 'ACTION_TIMEOUT') return true
  if (/\bACTION_TIMEOUT\b/.test(String(error ?? ''))) return true
  if (!hasFiniteBudget()) return false
  try { remainingBudget(); return false } catch { return true }
}
export function rethrowBudgetExpired(error?: unknown) {
  if (isBudgetExpired(error)) throw error instanceof Error && error.message === 'ACTION_TIMEOUT' ? error : new Error('ACTION_TIMEOUT')
}
export function runWithBudget<T>(timeoutMs: number, operation: (budget: OperationBudget) => Promise<T>, scope: BudgetScope = 'operation') {
  const parent = budgets.getStore()
  const ownDeadline = performance.now() + timeoutMs
  const budget: OperationBudget = { deadline: Math.min(parent?.deadline ?? Infinity, ownDeadline), ownDeadline, scope, dispatchStarted: false, parent }
  return budgets.run(budget, () => operation(budget))
}
export function remainingBudget(fallback = 0): number {
  const budget = budgets.getStore()
  let deadline = budget?.deadline ?? Infinity
  for (let ancestor = budget?.parent; ancestor; ancestor = ancestor.parent) deadline = Math.min(deadline, ancestor.deadline)
  if (!Number.isFinite(deadline)) return fallback
  const remaining = Math.floor(deadline - performance.now())
  if (remaining <= 0) throw new Error('ACTION_TIMEOUT')
  return fallback > 0 ? Math.min(fallback, remaining) : remaining
}

// Pause only this action's budget. Any enclosing operation still bounds the read.
export async function runWithSeparateBudget<T>(timeoutMs: number, operation: () => Promise<T>): Promise<T> {
  remainingBudget()
  const action = budgets.getStore()
  const started = performance.now()
  const parent = action?.parent
  const ownDeadline = started + timeoutMs
  const budget: OperationBudget = { deadline: Math.min(parent?.deadline ?? Infinity, ownDeadline), ownDeadline, scope: 'operation', dispatchStarted: false, parent }
  try {
    return await budgets.run(budget, async () => {
      const result = await operation()
      remainingBudget()
      return result
    })
  } finally {
    const elapsed = performance.now() - started
    if (action) { action.deadline += elapsed; action.ownDeadline += elapsed }
  }
}
export function markDispatchStarted() {
  checkDebuggerGuard(true)
  remainingBudget()
  let budget = budgets.getStore()
  while (budget) { budget.dispatchStarted = true; budget = budget.parent }
}
