// Face detection with the small YuNet network (MIT, resources/yunet.onnx) on the CPU, about 7 ms a frame.
import * as ort from 'onnxruntime-node'
import type { Face } from '../shared/measured.ts'

export const FACE_INPUT = 640 // the network takes a square picture of this size

let net: Promise<ort.InferenceSession> | null = null

/** Faces in an RGB frame of w × h pixels (longest side at most 640), the largest first. `rgb` is read before this returns. */
export async function findFaces(model: string, rgb: Uint8Array, w: number, h: number): Promise<Face[]> {
  const S = FACE_INPUT
  const input = new Float32Array(3 * S * S)
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 3
      const o = y * S + x
      input[o] = rgb[i + 2] // the network reads blue, green, red
      input[S * S + o] = rgb[i + 1]
      input[2 * S * S + o] = rgb[i]
    }
  }
  net ??= ort.InferenceSession.create(model)
  const session = await net
  const out = await session.run({ [session.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, S, S]) })
  const found: Face[] = []
  for (const stride of [8, 16, 32]) {
    const cls = out[`cls_${stride}`].data as Float32Array
    const obj = out[`obj_${stride}`].data as Float32Array
    const box = out[`bbox_${stride}`].data as Float32Array
    const cols = S / stride
    for (let k = 0; k < cls.length; k++) {
      const score = Math.sqrt(Math.min(1, Math.max(0, cls[k])) * Math.min(1, Math.max(0, obj[k])))
      if (score < 0.6) continue
      const cx = ((k % cols) + box[k * 4]) * stride
      const cy = (Math.floor(k / cols) + box[k * 4 + 1]) * stride
      found.push([cx / w, cy / h, (Math.exp(box[k * 4 + 2]) * stride) / w, score])
    }
  }
  // one box per face: the surest wins, others with nearly the same middle go
  found.sort((a, b) => b[3] - a[3])
  const kept: Face[] = []
  for (const f of found) if (!kept.some((k) => Math.hypot(k[0] - f[0], ((k[1] - f[1]) * h) / w) < Math.max(k[2], f[2]) * 0.5)) kept.push(f)
  return kept.map((f) => f.map((v) => Math.round(v * 1000) / 1000) as Face).sort((a, b) => b[2] - a[2])
}
