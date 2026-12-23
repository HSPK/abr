import UTIF from "utif";

self.onmessage = ({ data }: MessageEvent<Uint8Array<ArrayBuffer>>) => {
  try {
    const image = UTIF.decode(data.buffer)[0];
    const width = Number(image.t256), height = Number(image.t257);
    if (!(width > 0 && height > 0 && width * height <= 24_000_000)) throw new Error("Unsupported dimensions");
    UTIF.decodeImage(data.buffer, image);
    const pixels = new Uint8ClampedArray(UTIF.toRGBA8(image));
    self.postMessage(new ImageData(pixels, width, height), { transfer: [pixels.buffer] });
  } catch { self.postMessage(null); }
};
