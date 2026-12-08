import type { AnimProp, Clip, Easing, Keyframe } from './types.ts'

export const ease = {
  linear: (t: number) => t,
  in: (t: number) => t * t * t,
  out: (t: number) => 1 - (1 - t) ** 3,
  inOut: (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2),
  outBack: (t: number) => {
    const c1 = 1.70158
    const c3 = c1 + 1
    return 1 + c3 * (t - 1) ** 3 + c1 * (t - 1) ** 2
  }
}

const curve = (e: Easing | undefined, t: number): number => {
  switch (e) {
    case 'ease-in':
      return ease.in(t)
    case 'ease-out':
      return ease.out(t)
    case 'ease-in-out':
      return ease.inOut(t)
    case 'hold':
      return 0
    default:
      return t
  }
}

/** Value of a keyframe track at clip-local time t. The easing of a keyframe shapes the segment leaving it. */
export function evalKeyframes(kfs: Keyframe[], t: number): number {
  if (t <= kfs[0].t) return kfs[0].v
  const last = kfs[kfs.length - 1]
  if (t >= last.t) return last.v
  for (let i = 0; i < kfs.length - 1; i++) {
    const a = kfs[i]
    const b = kfs[i + 1]
    if (t >= a.t && t <= b.t) {
      const span = b.t - a.t
      const k = span <= 0 ? 1 : curve(a.ease, (t - a.t) / span)
      return a.v + (b.v - a.v) * k
    }
  }
  return last.v
}

const BASE: Record<Exclude<AnimProp, 'volume'>, (c: Clip) => number> = {
  x: (c) => c.transform.x,
  y: (c) => c.transform.y,
  scale: (c) => c.transform.scale,
  rotation: (c) => c.transform.rotation,
  opacity: (c) => c.transform.opacity
}

/** Animated property value at clip-local time t (keyframes override the static value). */
export function propAt(c: Clip, prop: AnimProp, local: number): number {
  const kfs = c.keyframes?.[prop]
  if (kfs && kfs.length) return evalKeyframes(kfs, local)
  return prop === 'volume' ? 1 : BASE[prop](c)
}

export const clamp = (v: number, a: number, b: number): number => Math.min(b, Math.max(a, v))
