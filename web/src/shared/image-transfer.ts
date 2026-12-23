export function isImageFile(file: File): boolean {
  return file.type.startsWith("image/") ||
    (!file.type && /\.(png|jpe?g|webp|gif|bmp|avif|heic|heif|tiff?|svg|ico|jfif)$/i.test(file.name));
}

export function transferImages(data: DataTransfer | null): File[] {
  if (!data) return [];
  const files = [...(data.files ?? [])].filter(isImageFile);
  if (files.length) return files;
  for (const item of data.items ?? []) {
    if (item.kind !== "file") continue;
    const file = item.getAsFile();
    if (file && isImageFile(file)) files.push(file);
  }
  return files;
}
