export interface CitationSource {
  id: string;
  title?: string;
  path?: string;
  provider?: string;
  url?: string;
}
export interface Citations {
  sources: CitationSource[];
  spans: { startIndex: number; endIndex: number; references: { sourceId: string }[] }[];
}
export function citationUrl(value: unknown): string | undefined;
export function normalizeCitations(value: unknown, sanitize?: (text: string) => string): Citations | undefined;
