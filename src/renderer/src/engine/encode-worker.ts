// Compresses finished export frames beside the page's own thread. Fetching a frame from the GPU and
// encoding it takes many times longer than drawing it, and several workers can do it side by side.
let canvas: OffscreenCanvas | undefined

async function encode(frame: ImageBitmap): Promise<ArrayBuffer> {
  canvas ??= new OffscreenCanvas(frame.width, frame.height)
  canvas.getContext('bitmaprenderer')!.transferFromImageBitmap(frame)
  return (await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.93 })).arrayBuffer()
}

// reportError ends up in the page as the worker's error event
onmessage = ({ data }: MessageEvent<ImageBitmap>): void => void encode(data).then((jpeg) => postMessage(jpeg, { transfer: [jpeg] }), reportError)

export {}
