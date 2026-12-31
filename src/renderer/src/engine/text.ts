import type { TextStyle } from '../../../shared/types.ts'

export function fontString(s: TextStyle, sizeMul = 1): string {
  return `${s.italic ? 'italic ' : ''}${s.fontWeight} ${s.fontSize * sizeMul}px "${s.fontFamily}", "Segoe UI Emoji", sans-serif`
}

export const applyCase = (text: string, s: TextStyle): string => (s.uppercase ? text.toUpperCase() : text)

/** Word-wrap text to maxWidth px. ctx.font and letterSpacing must already be set. */
export function wrapLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const out: string[] = []
  for (const para of text.split('\n')) {
    const words = para.split(/\s+/).filter(Boolean)
    if (!words.length) {
      out.push('')
      continue
    }
    let line = words[0]
    for (let i = 1; i < words.length; i++) {
      const next = `${line} ${words[i]}`
      if (ctx.measureText(next).width > maxWidth) {
        out.push(line)
        line = words[i]
      } else line = next
    }
    out.push(line)
  }
  return out
}

/** As few lines as wrapLines makes, but about equally long: no single word is left over. */
export function evenLines(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  let best = wrapLines(ctx, text, maxWidth)
  if (best.length < 2) return best
  let [low, high] = [0, maxWidth]
  for (let i = 0; i < 7; i++) {
    const middle = (low + high) / 2
    const lines = wrapLines(ctx, text, middle)
    if (lines.length > best.length) low = middle
    else [best, high] = [lines, middle]
  }
  return best
}

export function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  ctx.beginPath()
  ctx.roundRect(x, y, w, h, Math.max(0, Math.min(r, w / 2, h / 2)))
}

export function setupFont(ctx: CanvasRenderingContext2D, s: TextStyle, sizeMul = 1): void {
  ctx.font = fontString(s, sizeMul)
  ctx.letterSpacing = `${s.letterSpacing * sizeMul}px`
  ctx.textBaseline = 'middle'
}

/** Shadow offsets/blur are in device pixels, so they need the total scale applied by hand. */
export function applyShadow(ctx: CanvasRenderingContext2D, s: TextStyle, pxScale: number): void {
  if (!s.shadow) return
  ctx.shadowColor = s.shadow.color
  ctx.shadowBlur = s.shadow.blur * pxScale
  ctx.shadowOffsetX = s.shadow.x * pxScale
  ctx.shadowOffsetY = s.shadow.y * pxScale
}
export function clearShadow(ctx: CanvasRenderingContext2D): void {
  ctx.shadowColor = 'transparent'
  ctx.shadowBlur = 0
  ctx.shadowOffsetX = 0
  ctx.shadowOffsetY = 0
}

/** One piece of text with its shadow, outline and glow. Leaves the canvas state changed: save it first. */
export function paintText(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, s: TextStyle, color: string, pxScale: number): void {
  if (!s.background) applyShadow(ctx, s, pxScale)
  if (s.stroke && s.stroke.width > 0) {
    ctx.lineJoin = s.stroke.join ?? 'round'
    ctx.miterLimit = 4
    ctx.lineWidth = s.stroke.width * 2
    ctx.strokeStyle = s.stroke.color
    ctx.strokeText(text, x, y)
    clearShadow(ctx)
  }
  ctx.fillStyle = color
  ctx.fillText(text, x, y)
  if (s.glow) {
    clearShadow(ctx)
    ctx.shadowColor = color
    ctx.shadowBlur = s.glow * pxScale
    ctx.fillText(text, x, y)
  }
}

/** Draw a styled text block centered on the origin. `chars` (0..1) reveals text progressively. Returns block size. */
export function drawTextBlock(ctx: CanvasRenderingContext2D, raw: string, s: TextStyle, canvasW: number, pxScale: number, chars = 1): { w: number; h: number } {
  setupFont(ctx, s)
  const text = applyCase(raw, s)
  const lines = wrapLines(ctx, text, s.maxWidth * canvasW)
  const lineH = s.fontSize * s.lineHeight
  const widths = lines.map((l) => ctx.measureText(l).width)
  const blockW = Math.max(1, ...widths)
  const blockH = lines.length * lineH
  const top = -blockH / 2
  if (s.background) {
    const pad = s.background.padding
    ctx.save()
    applyShadow(ctx, s, pxScale)
    ctx.fillStyle = s.background.color
    roundRectPath(ctx, -blockW / 2 - pad, top - pad * 0.6, blockW + pad * 2, blockH + pad * 1.2, s.background.radius)
    ctx.fill()
    ctx.restore()
  }
  let budget = chars >= 1 ? Infinity : Math.floor(text.replace(/\n/g, '').length * Math.max(0, chars))
  ctx.textAlign = s.align
  const x = s.align === 'left' ? -blockW / 2 : s.align === 'right' ? blockW / 2 : 0
  lines.forEach((line, i) => {
    if (budget <= 0) return
    const shown = line.length > budget ? line.slice(0, budget) : line
    budget -= line.length
    const y = top + lineH * (i + 0.5)
    ctx.save()
    paintText(ctx, shown, x, y, s, s.color, pxScale)
    ctx.restore()
  })
  return { w: blockW, h: blockH }
}
