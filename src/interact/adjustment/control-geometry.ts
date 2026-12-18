import type { UiElement } from '../model.js'
import { _normalize } from '../targeting/element-helpers.js'

export function _buildControlPoint(bounds: [number, number, number, number], ratio: number, axis: 'horizontal' | 'vertical') {
    const clampedRatio = Math.max(0, Math.min(1, ratio))
    const [left, top, right, bottom] = bounds
    const width = Math.max(1, right - left)
    const height = Math.max(1, bottom - top)
    const insetX = Math.max(8, Math.min(24, Math.floor(width * 0.08)))
    const insetY = Math.max(8, Math.min(24, Math.floor(height * 0.08)))
    if (axis === 'vertical') {
      const usableHeight = Math.max(1, height - (insetY * 2))
      return {
        x: Math.floor((left + right) / 2),
        y: Math.floor(bottom - insetY - (usableHeight * clampedRatio))
      }
    }
    const usableWidth = Math.max(1, width - (insetX * 2))
    return {
      x: Math.floor(left + insetX + (usableWidth * clampedRatio)),
      y: Math.floor((top + bottom) / 2)
    }
  }

export function _conservativeControlRatio(
    bounds: [number, number, number, number],
    targetValue: number,
    currentValue: number | null,
    min: number,
    max: number,
    axis: 'horizontal' | 'vertical'
  ): number {
    if (targetValue <= min) return 0
    if (targetValue >= max) return 1
    const range = Math.max(1, max - min)
    const targetRatio = (targetValue - min) / range
    const stepRatio = 1 / range
    const centerBias = stepRatio / 2
    const direction = currentValue === null ? 0 : Math.sign(targetValue - currentValue)
    const controlLengthPx = axis === 'vertical' ? Math.max(1, bounds[3] - bounds[1]) : Math.max(1, bounds[2] - bounds[0])
    const edgeWindow = Math.max(3, Math.floor(range * 0.1))
    const isNearLowEdge = targetValue - min <= edgeWindow
    const isNearHighEdge = max - targetValue <= edgeWindow
    const directionBias = direction > 0
      ? -stepRatio * 0.15
      : direction < 0
        ? stepRatio * 0.65
        : 0
    const pixelBasedMargin = Math.min(0.03, Math.max(0.005, 2 / controlLengthPx))
    const endpointMargin = Math.max(stepRatio * 0.5, pixelBasedMargin)
    const edgeBias = isNearLowEdge
      ? endpointMargin
      : isNearHighEdge
        ? Math.max(stepRatio * 0.4, endpointMargin * 0.75)
        : 0
    return Math.min(
      1 - (endpointMargin * 0.25),
      Math.max(endpointMargin, targetRatio + centerBias + directionBias + edgeBias)
    )
  }

export function _buildConservativeControlPoint(
    bounds: [number, number, number, number],
    targetValue: number,
    currentValue: number | null,
    min: number,
    max: number,
    axis: 'horizontal' | 'vertical'
  ) {
    return _buildControlPoint(bounds, _conservativeControlRatio(bounds, targetValue, currentValue, min, max, axis), axis)
  }

export function _nextControlRatio(
    samples: Array<{ ratio: number; value: number }>,
    bounds: [number, number, number, number],
    targetValue: number,
    currentValue: number | null,
    min: number,
    max: number,
    axis: 'horizontal' | 'vertical'
  ): number {
    if (samples.length === 0) return _conservativeControlRatio(bounds, targetValue, currentValue, min, max, axis)
    const last = samples[samples.length - 1]!
    const observed = currentValue ?? last.value
    const range = Math.max(1, max - min)
    let nextRatio: number | null = null
    for (let i = samples.length - 2; i >= 0; i--) {
      const prev = samples[i]!
      if (prev.value !== last.value && prev.ratio !== last.ratio) {
        const slope = (last.ratio - prev.ratio) / (last.value - prev.value)
        if (Number.isFinite(slope) && slope > 0) {
          nextRatio = last.ratio + ((targetValue - observed) * slope)
          break
        }
      }
    }
    if (nextRatio === null) {
      nextRatio = last.ratio + ((targetValue - observed) / range)
    }
    const clamped = Math.max(0, Math.min(1, nextRatio))
    const prevSample = samples.length >= 2 ? samples[samples.length - 2]! : null
    const stalled = clamped === last.ratio || (prevSample !== null && prevSample.value === last.value)
    if (stalled && Math.abs(clamped - last.ratio) < 0.002) {
      const minStep = Math.max(0.015, 1 / range)
      return Math.max(0, Math.min(1, last.ratio + (Math.sign(targetValue - observed) * minStep)))
    }
    return clamped
  }

export function _buildAdjustmentProbePoints(
    bounds: [number, number, number, number],
    targetValue: number,
    currentValue: number | null,
    min: number,
    max: number,
    axis: 'horizontal' | 'vertical'
  ) {
    const targetPoint = _buildConservativeControlPoint(bounds, targetValue, currentValue, min, max, axis)
    const currentPoint = currentValue !== null
      ? _buildControlPoint(bounds, (currentValue - min) / (max - min), axis)
      : _buildControlPoint(bounds, 0.5, axis)

    const [left, top, right, bottom] = bounds
    const width = Math.max(1, right - left)
    const height = Math.max(1, bottom - top)
    const crossAxisBumps = axis === 'horizontal'
      ? [Math.max(24, Math.floor(height * 0.75)), Math.max(40, Math.floor(height * 1.5))]
      : [Math.max(24, Math.floor(width * 0.75)), Math.max(40, Math.floor(width * 1.5))]

    const clampPoint = (point: { x: number, y: number }) => ({
      x: axis === 'horizontal'
        ? Math.max(left, Math.min(right, point.x))
        : Math.max(left, Math.min(right + Math.max(width, height), point.x)),
      y: axis === 'vertical'
        ? Math.max(top, Math.min(bottom, point.y))
        : Math.max(top, Math.min(bottom + Math.max(height, width), point.y))
    })

    const probes = [targetPoint, currentPoint]
    for (const bump of crossAxisBumps) {
      if (axis === 'horizontal') {
        probes.push(
          { x: targetPoint.x, y: bottom + bump },
          { x: currentPoint.x, y: bottom + bump }
        )
      } else {
        probes.push(
          { x: right + bump, y: targetPoint.y },
          { x: right + bump, y: currentPoint.y }
        )
      }
    }

    return Array.from(
      new Map(
        probes
          .map(clampPoint)
          .map((point) => [`${point.x}:${point.y}`, point] as const)
      ).values()
    )
  }

export function _controlAxis(el: UiElement, bounds: [number, number, number, number]): 'horizontal' | 'vertical' {
    const type = _normalize(el.type ?? el.class ?? '')
    const role = _normalize(el.role ?? '')
    if (/vertical/.test(type) || /vertical/.test(role)) return 'vertical'
    if (/horizontal/.test(type) || /horizontal/.test(role)) return 'horizontal'
    return (bounds[3] - bounds[1]) > (bounds[2] - bounds[0]) ? 'vertical' : 'horizontal'
  }
