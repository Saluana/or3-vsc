export type Or3ScrollItemKey = string | number;

/** A stable point within a rendered item, suitable for restoring a viewport. */
export interface Or3ScrollAnchorPoint {
    key: Or3ScrollItemKey;
    withinItem: number;
    /** Original item index used when a key is no longer present. */
    index: number;
}

/**
 * Lightweight public viewport state. It intentionally stores keys and offsets,
 * never DOM nodes or the virtualizer's internal measurement cache.
 */
export interface Or3ScrollViewState {
    version: 1;
    contentKey?: Or3ScrollItemKey;
    mode: 'bottom' | 'anchor';
    anchors?: Or3ScrollAnchorPoint[];
    scrollTop: number;
}

export interface Or3ScrollProps<T> {
    items: T[];
    estimateHeight?: number;
    /**
     * Expected height of one row, used until it is measured. Estimates close
     * to the real heights keep the scrollbar steady and let a long touch fling
     * cross unvisited rows without a position correction. Read when a row
     * enters the list; an invalid result falls back to `estimateHeight`.
     */
    estimateItemHeight?: (item: T, index: number) => number;
    overscan?: number;
    prefetchOverscan?: number;
    itemKey: keyof T | ((item: T) => Or3ScrollItemKey);
    maintainBottom?: boolean;
    loadingHistory?: boolean;
    tailCount?: number;
    paddingBottom?: number;
    paddingTop?: number;
    bottomThreshold?: number;
    autoscrollThreshold?: number;
    mutationMode?: 'append-prepend' | 'arbitrary';
    contentKey?: Or3ScrollItemKey;
    /**
     * Bump this number to invalidate mounted row content when an item is
     * replaced in a stable `items` array without reassigning the array (for
     * example, patching a streaming tail). Structural reconciliation still
     * depends only on `items` and `mutationMode`.
     */
    rowContentRevision?: number;
}

export interface Or3ScrollPrefetchRange {
    startIndex: number;
    endIndex: number;
}
