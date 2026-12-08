// GPU chroma keyer (OBS-style UV distance). One shared WebGL canvas; callers draw its
// output immediately, before the next keyed clip reuses it.
import type { ChromaKey } from '../../../shared/types.ts'

const VERT = `#version 300 es
in vec2 pos; out vec2 uv;
void main() { uv = vec2(pos.x * 0.5 + 0.5, 0.5 - pos.y * 0.5); gl_Position = vec4(pos, 0.0, 1.0); }`

const FRAG = `#version 300 es
precision mediump float;
in vec2 uv; out vec4 color;
uniform sampler2D tex; uniform vec3 keyColor; uniform float similarity; uniform float smoothness;
vec2 rgbToUv(vec3 c) { return vec2(c.r * -0.169 + c.g * -0.331 + c.b * 0.5 + 0.5, c.r * 0.5 + c.g * -0.419 + c.b * -0.081 + 0.5); }
void main() {
  vec4 c = texture(tex, uv);
  float d = distance(rgbToUv(c.rgb), rgbToUv(keyColor));
  float base = d - similarity;
  float alpha = pow(clamp(base / max(smoothness, 0.001), 0.0, 1.0), 1.5);
  float spill = pow(clamp(base / 0.1, 0.0, 1.0), 1.5);
  float luma = dot(c.rgb, vec3(0.2126, 0.7152, 0.0722));
  color = vec4(mix(vec3(luma), c.rgb, spill) * alpha, alpha);
}`

let gl: WebGL2RenderingContext | null = null
let canvas: HTMLCanvasElement | null = null
let prog: WebGLProgram | null = null
let failed = false

function init(): boolean {
  if (gl) return true
  if (failed) return false
  canvas = document.createElement('canvas')
  gl = canvas.getContext('webgl2', { premultipliedAlpha: true, preserveDrawingBuffer: true })
  if (!gl) {
    failed = true
    return false
  }
  const sh = (type: number, src: string): WebGLShader => {
    const s = gl!.createShader(type)!
    gl!.shaderSource(s, src)
    gl!.compileShader(s)
    if (!gl!.getShaderParameter(s, gl!.COMPILE_STATUS)) throw new Error(gl!.getShaderInfoLog(s) ?? 'shader error')
    return s
  }
  prog = gl.createProgram()!
  gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT))
  gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG))
  gl.linkProgram(prog)
  gl.useProgram(prog)
  const buf = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, buf)
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW)
  const loc = gl.getAttribLocation(prog, 'pos')
  gl.enableVertexAttribArray(loc)
  gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0)
  const tex = gl.createTexture()
  gl.bindTexture(gl.TEXTURE_2D, tex)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE)
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE)
  return true
}

const hexToRgb = (hex: string): [number, number, number] => {
  const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/i.exec(hex) ?? ['', '00', 'ff', '00']
  return [parseInt(m[1], 16) / 255, parseInt(m[2], 16) / 255, parseInt(m[3], 16) / 255]
}

/** Returns a canvas with the keyed source at w×h, or null if WebGL is unavailable. */
export function chromaKey(src: TexImageSource, w: number, h: number, key: ChromaKey): HTMLCanvasElement | null {
  try {
    if (!init() || !gl || !canvas || !prog) return null
    const cw = Math.max(1, Math.min(2048, Math.round(w)))
    const ch = Math.max(1, Math.min(2048, Math.round(h)))
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw
      canvas.height = ch
    }
    gl.viewport(0, 0, cw, ch)
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, src)
    gl.uniform3fv(gl.getUniformLocation(prog, 'keyColor'), hexToRgb(key.color))
    gl.uniform1f(gl.getUniformLocation(prog, 'similarity'), key.similarity)
    gl.uniform1f(gl.getUniformLocation(prog, 'smoothness'), key.smoothness)
    gl.clearColor(0, 0, 0, 0)
    gl.clear(gl.COLOR_BUFFER_BIT)
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4)
    return canvas
  } catch (e) {
    console.warn('chroma key failed', e)
    failed = true
    return null
  }
}
