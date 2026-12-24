export function isWorkspacePath(path: string) {
  return /^\/(?:settings|[mc](?:\/[\w-]{8})?)?$/.test(path)
    || /^\/inbox(?:\/archive)?(?:\/[1-9]\d{0,14})?$/.test(path)
    || /^\/p\/[\w-]{8}(?:\/(?:a|i(?:\/[1-9]\d{0,15})?|d\/[\w-]{4}|m\/[\w-]{4}(?:\/i)?))?$/.test(path)
    || /^\/s\/[\w-]{8}(?:\/(?:[1-9]\d{0,14}|a\/[\w-]{4}))?$/.test(path);
}
