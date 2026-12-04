// Runs off the main thread: draws the transferred bitmap onto an OffscreenCanvas
// and JPEG-encodes it there, so capture + encode never blocks page rendering.
let offscreen = null;
let ctx = null;

self.onmessage = async (event) => {
    const { bitmap, quality } = event.data;

    if (!offscreen || offscreen.width !== bitmap.width || offscreen.height !== bitmap.height) {
        offscreen = new OffscreenCanvas(bitmap.width, bitmap.height);
        ctx = offscreen.getContext('2d');
    }

    ctx.drawImage(bitmap, 0, 0);
    bitmap.close();

    const blob = await offscreen.convertToBlob({ type: 'image/jpeg', quality });
    self.postMessage({ blob });
};
