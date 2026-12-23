export function nextTabIndex(key: string, index: number, count: number): number {
  if (index < 0 || index >= count) return -1;
  switch (key) {
    case "ArrowLeft": return (index + count - 1) % count;
    case "ArrowRight": return (index + 1) % count;
    case "Home": return 0;
    case "End": return count - 1;
    default: return -1;
  }
}
