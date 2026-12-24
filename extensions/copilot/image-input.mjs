export const MAX_IMAGES = 10;
export const MAX_IMAGE_BYTES = 512 * 1024;
export const MAX_COMMAND_BYTES = 8 * 1024 * 1024;
export const MAX_PENDING_INPUT_BYTES = 16 * 1024 * 1024;
export const MAX_IMAGE_EDGE = 2048;
export const imageMimeTypes = ["image/png", "image/jpeg"];

/** Copy an atob-style binary string without generic per-byte callbacks. */
export function binaryBytes(binary) {
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

export function imageInfo(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (offset, value) => [...value].every((character, i) => bytes[offset + i] === character.charCodeAt(0));
  if (bytes.length >= 24 && bytes[0] === 137 && ascii(1, "PNG\r\n\x1a\n") && ascii(12, "IHDR")) {
    return { mimeType: "image/png", width: view.getUint32(16), height: view.getUint32(20) };
  }
  if (bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216) {
    let offset = 2;
    while (offset + 3 < bytes.length) {
      if (bytes[offset++] !== 255) return;
      while (bytes[offset] === 255) offset++;
      const marker = bytes[offset++];
      if (marker === 217 || marker === 218) return;
      if (marker === 1 || marker >= 208 && marker <= 215) continue;
      if (offset + 2 > bytes.length) return;
      const length = view.getUint16(offset);
      if (length < 2 || offset + length > bytes.length) return;
      if ([192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207].includes(marker)) {
        if (length < 8) return;
        return { mimeType: "image/jpeg", width: view.getUint16(offset + 5), height: view.getUint16(offset + 3) };
      }
      offset += length;
    }
  }
  if (bytes.length >= 25 && ascii(0, "RIFF") && ascii(8, "WEBP")) {
    if (bytes.length >= 30 && ascii(12, "VP8X")) return { mimeType: "image/webp",
      width: 1 + bytes[24] + (bytes[25] << 8) + (bytes[26] << 16),
      height: 1 + bytes[27] + (bytes[28] << 8) + (bytes[29] << 16) };
    if (bytes.length >= 30 && ascii(12, "VP8 ") && bytes[23] === 157 && bytes[24] === 1 && bytes[25] === 42) return {
      mimeType: "image/webp", width: view.getUint16(26, true) & 16383, height: view.getUint16(28, true) & 16383,
    };
    if (ascii(12, "VP8L") && bytes[20] === 47) return {
      mimeType: "image/webp", width: 1 + ((bytes[21] | bytes[22] << 8) & 16383),
      height: 1 + ((bytes[22] >> 6 | bytes[23] << 2 | bytes[24] << 10) & 16383),
    };
  }
}

export function imageCountLimit(adapter) {
  return adapter === "codex" ? Infinity : MAX_IMAGES;
}

export function imageInputError(images, adapter) {
  if (Array.isArray(images) && images.length > imageCountLimit(adapter)) return `Choose between 1 and ${MAX_IMAGES} images.`;
  return imagePayloadError(images);
}

export function imagePayloadError(images) {
  if (!Array.isArray(images) || images.length < 1) return "Choose at least one image.";
  let encodedBytes = 0;
  for (const image of images) {
    if (!image || typeof image !== "object" || Object.keys(image).some(key => !["mimeType", "data", "name"].includes(key)) ||
        !imageMimeTypes.includes(image.mimeType) || typeof image.data !== "string" ||
        image.data.length > Math.ceil(MAX_IMAGE_BYTES / 3) * 4 || image.data.length % 4 ||
        !/^[A-Za-z0-9+/]+={0,2}$/.test(image.data) ||
        image.name !== undefined && (typeof image.name !== "string" || !image.name || image.name.length > 128 || /[\u0000-\u001f\u007f/\\]/u.test(image.name))) {
      return "Invalid image attachment.";
    }
    encodedBytes += image.data.length;
    if (encodedBytes > MAX_COMMAND_BYTES) return "Images exceed the command size limit.";
    let binary;
    try { binary = atob(image.data); } catch { return "Invalid image encoding."; }
    if (binary.length > MAX_IMAGE_BYTES || btoa(binary) !== image.data) return "Invalid image encoding or size.";
    const info = imageInfo(binaryBytes(binary));
    if (!info || info.mimeType !== image.mimeType || !info.width || !info.height ||
        info.width > MAX_IMAGE_EDGE || info.height > MAX_IMAGE_EDGE) return "Unsupported image format or dimensions.";
  }
}

export function fitsImageCommand(command) {
  // Smaller batches already fit by construction. Include the daemon envelope for larger ones.
  return !command.attachments || command.attachments.length <= MAX_IMAGES ||
    new TextEncoder().encode(JSON.stringify({ type: "command", command })).byteLength <= MAX_COMMAND_BYTES;
}

export function imageIdentity(images) {
  return images?.map(image => [image.mimeType, image.name ?? null, image.data]);
}
