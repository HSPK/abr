import type { Direction, RowInsets } from "./state.ts";

export interface VirtualItem { key: string; revision: string; sequence: number; sequences?: number[] }
export interface ReadingAnchor { key: string; offset: number; inset?: number; clampToEnd?: boolean; alignStart?: boolean }
export interface ScrollPosition { inputTop: number; top: number; bottom: number; following: boolean; direction?: Direction | null }
export interface CachedItem {
  wrapper: HTMLDivElement;
  element: HTMLElement | null;
  revision: string | null;
  observed: boolean;
  cost: number;
  gap?: number;
  after?: number;
  width?: number;
  insetStart?: number;
  insetEnd?: number;
  anchorInset?: number;
  measuredWidth?: number;
}
export interface VirtualListOptions<T extends VirtualItem> {
  viewport: HTMLElement;
  empty?: HTMLElement;
  render: (item: T, existing: HTMLElement | null) => HTMLElement;
  prepare?: (item: T) => boolean;
  dispose?: (element: HTMLElement) => void;
  estimate?: (item: T) => number;
  fixedRowHeight?: number;
  inlineWidth?: (item: T, element: HTMLElement | null | undefined, open: boolean) => number | null;
  inlineInsets?: (style: CSSStyleDeclaration) => RowInsets;
  rowGap?: (item: T, previous: T | undefined) => number;
  rowAfter?: (item: T, next: T | undefined) => number;
  canAnchor?: (item: T) => boolean;
  anchorElement?: (item: T, element: HTMLElement) => Element | null | undefined;
  onScroll?: (position: ScrollPosition) => void;
  onScrollIntent?: () => void;
  onMount?: (item: T) => void;
  onItemActive?: (element: HTMLElement, active: boolean) => void;
  onLayout?: () => void;
  overscan?: number;
  maximum?: number;
  cacheLimit?: number;
  cacheCost?: (item: T) => number;
  preserveFocus?: boolean;
  endPadding?: number;
  origin?: "start" | "end";
  canResumeFollowing?: () => boolean;
}
