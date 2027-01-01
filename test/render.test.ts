import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultTextStyle, newProject } from '../src/shared/defaults.ts'
import { addGenericClip } from '../src/shared/ops.ts'
import type { Project } from '../src/shared/types.ts'
import { renderFrame } from '../src/renderer/src/engine/render.ts'
import { evenLines, wrapLines } from '../src/renderer/src/engine/text.ts'

/** The texts a frame draws, each with its opacity. */
function texts(p: Project, t: number, editing?: string[]): { text: string; alpha: number }[] {
  const drawn: { text: string; alpha: number }[] = []
  const own: Record<string, unknown> = { globalAlpha: 1, measureText: () => ({ width: 100 }), fillText: (text: string) => drawn.push({ text, alpha: Number(own.globalAlpha) }) }
  const ctx: unknown = new Proxy(own, { get: (o, k) => o[String(k)] ?? (() => ctx) })
  renderFrame(ctx as CanvasRenderingContext2D, p, t, { scale: 1, media: () => null, projectDuration: 5, editing })
  return drawn
}

test('a clip being edited shows on its first frame, where its entrance starts from nothing', () => {
  const p = newProject()
  const title = addGenericClip(p, 'text', { text: 'Hello', style: defaultTextStyle({}), animIn: { type: 'fade', duration: 0.4 } }, { start: 1, duration: 4 })
  assert.equal(texts(p, 1).length, 0)
  assert.deepEqual(texts(p, 1, [title.id]), [{ text: 'Hello', alpha: 1 }])
  // from the second frame on it plays as in the export
  assert.deepEqual(texts(p, 1 + 1 / p.fps, [title.id]), texts(p, 1 + 1 / p.fps))
  assert.ok(texts(p, 1 + 1 / p.fps)[0].alpha < 0.5)
})

test('a component being edited shows past its own entrance on its first frame', () => {
  const p = newProject()
  const c = addGenericClip(p, 'component', { component: 'lower-third', props: {} }, { start: 1, duration: 4 })
  assert.ok(texts(p, 1).every((x) => x.alpha === 0))
  assert.ok(texts(p, 1, [c.id]).every((x) => x.alpha === 1))
  c.component = 'countdown'
  assert.equal(texts(p, 1, [c.id])[0].text, '3')
})

test('building captions break into even lines', () => {
  const ctx = { measureText: (s: string) => ({ width: s.length }) } as CanvasRenderingContext2D
  assert.deepEqual(wrapLines(ctx, 'YOU WANT TO MARRY HER?', 17), ['YOU WANT TO MARRY', 'HER?'])
  assert.deepEqual(evenLines(ctx, 'YOU WANT TO MARRY HER?', 17), ['YOU WANT TO', 'MARRY HER?'])
  assert.deepEqual(evenLines(ctx, "THAT'S OUR WEDDING CEREMONY", 17), ["THAT'S OUR", 'WEDDING CEREMONY'])
  assert.deepEqual(evenLines(ctx, 'YOU GET IT!', 17), ['YOU GET IT!'])
})
