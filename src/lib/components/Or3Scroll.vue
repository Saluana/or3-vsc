<script setup lang="ts" generic="T">
import {
    computed,
    nextTick,
    onMounted,
    onUnmounted,
    ref,
    useSlots,
    watch,
    type ComponentPublicInstance,
} from 'vue';
import { VirtualizerEngine } from '../core/virtualizer';
import { registerJumpIndex } from '../composables/useScrollJump';
import { resizeObserverManager } from '../measurement/observer';
import type {
    Or3ScrollItemKey,
    Or3ScrollProps,
    Or3ScrollViewState,
} from './types';

type ItemKey = Or3ScrollItemKey;
type ScrollMode =
    | 'followingBottom'
    | 'userBrowsing'
    | 'programmaticJump'
    | 'compensatingLayout';
type InternalScrollOwner = 'bottom' | 'jump' | 'compensation' | null;

const props = withDefaults(defineProps<Or3ScrollProps<T>>(), {
    estimateHeight: 50,
    overscan: 200,
    prefetchOverscan: 0,
    maintainBottom: true,
    loadingHistory: false,
    tailCount: 0,
    paddingBottom: 0,
    paddingTop: 0,
    bottomThreshold: 3,
    autoscrollThreshold: 10,
    mutationMode: 'append-prepend',
    contentKey: undefined,
    rowContentRevision: 0,
    estimateItemHeight: undefined,
});

const emit = defineEmits<{
    (
        e: 'scroll',
        payload: {
            scrollTop: number;
            scrollHeight: number;
            clientHeight: number;
            isAtBottom: boolean;
        }
    ): void;
    (e: 'reachTop'): void;
    (e: 'reachBottom'): void;
    (e: 'prefetchRange', payload: { startIndex: number; endIndex: number }): void;
}>();

const USER_SCROLL_END_DELAY = 140;
const MEASUREMENT_EPSILON = 0.5;
const slots = useSlots();
const safeEstimateHeight =
    Number.isFinite(props.estimateHeight) && props.estimateHeight > 0
        ? props.estimateHeight
        : 50;

const container = ref<HTMLElement | null>(null);
const track = ref<HTMLElement | null>(null);
const slice = ref<HTMLElement | null>(null);
const viewportHeight = ref(0);
const isAtBottom = ref(true);
const startIndex = ref(0);
const endIndex = ref(-1);
const offsetY = ref(0);
const totalHeight = ref(0);
// Track writes are synchronous. Keep the last commit for subsequent renders
// without scheduling a row render when only the track height changes.
let committedTrackHeight = 0;
const debugScrollTop = ref(0);

let latestScrollTop = 0;
let processedScrollTop = 0;
let scrollMode: ScrollMode = props.maintainBottom
    ? 'followingBottom'
    : 'userBrowsing';
let internalScrollOwner: InternalScrollOwner = null;
let internalScrollTarget: number | null = null;
let internalScrollSmooth = false;
let isUserScrolling = false;
let isTouchActive = false;
// Writing scrollTop on iOS interrupts native deceleration. Keep the measured
// model ahead of the physical scrollport until settling or running out of track.
let touchScrolling = false;
const touchOffset = ref(0);
const clearTouchOffset = () => {
    touchScrolling = false;
    touchOffset.value = 0;
};
let suppressNativeScrollEndUntil = 0;
let isMounted = false;
let isDestroyed = false;
let scrollFrame = 0;
let scrollFrameGeneration = 0;
let resetFrameOne = 0;
let resetFrameTwo = 0;
let userScrollEndTimeout: ReturnType<typeof setTimeout> | null = null;
let scrollEndGeneration = 0;
let contentGeneration = 0;
let activeContentKey = props.contentKey;
let resetGeneration = 0;
let jumpGeneration = 0;
let reachedTop = false;
let reachedBottom = false;
let lastPrefetchStart = -1;
let lastPrefetchEnd = -1;

const engine = new VirtualizerEngine({
    estimateHeight: safeEstimateHeight,
    overscanTop: props.overscan,
    overscanBottom: props.overscan,
    tailCount: props.tailCount,
    maxWindow: undefined,
});

let currentKeys: ItemKey[] = [];
const indexByKey = new Map<ItemKey, number>();
const heightByKey = new Map<ItemKey, number>();

const visibleItems = computed(() => {
    // Track the content revision so in-place item replacements at stable keys
    // refresh the mounted slice without re-running structural reconciliation.
    void props.rowContentRevision;
    const end = endIndex.value === -1 ? 0 : endIndex.value + 1;
    return props.items.slice(startIndex.value, end);
});

const getItemKey = (item: T): ItemKey => {
    if (typeof props.itemKey === 'function') return props.itemKey(item);
    const value = item[props.itemKey];
    if (
        import.meta.env.DEV &&
        typeof value !== 'string' &&
        typeof value !== 'number'
    ) {
        console.warn(
            `[or3-scroll] itemKey "${String(props.itemKey)}" resolved to non-string/number:`,
            value
        );
    }
    return value as ItemKey;
};

const requestFrame = (callback: (timestamp: number) => void): number => {
    if (import.meta.env.MODE === 'test') {
        queueMicrotask(() => callback(Date.now()));
        return -1;
    }
    if (typeof requestAnimationFrame === 'function') {
        return requestAnimationFrame(callback);
    }
    queueMicrotask(() => callback(Date.now()));
    return 0;
};

const cancelFrame = (id: number) => {
    if (id && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(id);
};

const quantizeHeight = (height: number): number => {
    const scale =
        typeof devicePixelRatio === 'number' && devicePixelRatio > 0
            ? devicePixelRatio
            : 1;
    return Math.round(height * scale) / scale;
};

// A hidden or detached list has no box. The browser then reports every row
// and the viewport as 0px, which says nothing about their real size.
const isRendered = () => !!container.value?.getClientRects().length;

const estimatesFor = (items: readonly T[], from = 0, to = items.length) => {
    const estimate = props.estimateItemHeight;
    return estimate && items.slice(from, to).map((item, i) => estimate(item, from + i));
};

const rebuildIndex = () => {
    indexByKey.clear();
    currentKeys.forEach((key, index) => indexByKey.set(key, index));
};

type AnchorPoint = {
    key: ItemKey;
    withinItem: number;
    index: number;
};

type Anchor = {
    candidates: AnchorPoint[];
};

const captureModelAnchor = (): Anchor | null => {
    if (currentKeys.length === 0) return null;
    if (container.value) latestScrollTop = container.value.scrollTop;
    const contentScrollTop = latestScrollTop + touchOffset.value - props.paddingTop;
    const index = engine.findIndexForOffset(Math.max(0, contentScrollTop));
    const key = currentKeys[index];
    if (key === undefined) return null;
    return {
        candidates: [{
            key,
            withinItem: contentScrollTop - engine.getOffsetForIndex(index),
            index,
        }],
    };
};

const captureAnchor = (): Anchor | null => {
    if (currentKeys.length === 0) return null;
    if (container.value) {
        latestScrollTop = container.value.scrollTop;
        const viewport = container.value.getBoundingClientRect();
        if (
            viewport.height > 0 &&
            Math.abs(viewport.height - container.value.clientHeight) < 2
        ) {
            const visibleAnchors: Array<AnchorPoint & { top: number }> = [];
            for (const [key, element] of itemElements) {
                const rect = element.getBoundingClientRect();
                if (
                    rect.bottom <= viewport.top + MEASUREMENT_EPSILON ||
                    rect.top >= viewport.bottom
                ) {
                    continue;
                }
                const index = indexByKey.get(key);
                if (index === undefined) continue;
                visibleAnchors.push({
                    key,
                    top: rect.top,
                    withinItem: viewport.top - rect.top,
                    index,
                });
            }
            if (visibleAnchors.length > 0) {
                visibleAnchors.sort((a, b) => a.top - b.top);
                return {
                    candidates: visibleAnchors.map((anchor) => ({
                        key: anchor.key,
                        withinItem: anchor.withinItem,
                        index: anchor.index,
                    })),
                };
            }
        }
    }
    return captureModelAnchor();
};

const setCommittedTrackHeight = (height: number) => {
    committedTrackHeight = Math.max(0, height);
    if (track.value) {
        track.value.style.height = `${currentCommittedScrollHeight()}px`;
    }
};

const applyScrollTop = (
    top: number,
    owner: Exclude<InternalScrollOwner, null>,
    smooth = false
) => {
    const target = container.value;
    if (!target) return;
    const max = Math.max(
        0,
        currentCommittedScrollHeight() -
            (viewportHeight.value || target.clientHeight)
    );
    const next = Math.max(0, Math.min(top, max));
    internalScrollOwner = owner;
    internalScrollTarget = next;
    internalScrollSmooth = smooth;
    if (smooth) target.scrollTo({ top: next, behavior: 'smooth' });
    else target.scrollTop = next;
    // Instant bottom writes already have the clamped model position. The
    // scroll frame reads back the browser position if it rounded the target.
    latestScrollTop = owner === 'bottom' && !smooth ? next : target.scrollTop;
};

// An instant write owns only the scroll event at its target; later native
// movement is the user's. Smooth requests and keyed jumps settle later.
const isInternalScroll = (top: number) =>
    internalScrollOwner !== null &&
    (internalScrollOwner === 'jump' ||
        internalScrollSmooth ||
        (internalScrollTarget !== null &&
            Math.abs(top - internalScrollTarget) < 1));

const restoreAnchor = (anchor: Anchor | null, recycleRows = true): boolean => {
    if (!anchor || !container.value) return false;
    let selected:
        | { point: AnchorPoint; index: number; displacement: number }
        | undefined;
    for (const point of anchor.candidates) {
        const index = indexByKey.get(point.key);
        if (index === undefined) continue;
        const displacement = Math.abs(index - point.index);
        if (!selected || displacement < selected.displacement) {
            selected = { point, index, displacement };
        }
    }
    if (!selected) return false;
    const next =
        props.paddingTop +
        engine.getOffsetForIndex(selected.index) +
        selected.point.withinItem;
    const physical = container.value.scrollTop;
    if (touchScrolling) {
        // The anchor already includes earlier corrections. Replace, don't add.
        touchOffset.value = next - physical;
        if (recycleRows) updateRange();
        return true;
    }
    if (Math.abs(next - physical) < MEASUREMENT_EPSILON) {
        return true;
    }
    const previousMode = scrollMode;
    scrollMode = 'compensatingLayout';
    applyScrollTop(next, 'compensation');
    scrollMode = previousMode;
    return true;
};

const contentScrollTop = () =>
    Math.max(0, latestScrollTop + touchOffset.value - Math.max(0, props.paddingTop));

const followsBottom = () =>
    props.maintainBottom &&
    scrollMode === 'followingBottom' &&
    !isUserScrolling &&
    !internalScrollSmooth;

const updateRange = () => {
    const { overscanTop, overscanBottom, maxWindow } = getOverscanConfig();
    engine.updateOverscan(overscanTop, overscanBottom);
    engine.updateMaxWindow(maxWindow);
    // A list following its bottom is pinned there before paint. Window from
    // that destination so new content never mounts its head rows first.
    const top = followsBottom()
        ? Math.max(0, engine.getTotalHeight() + props.paddingBottom - viewportHeight.value)
        : contentScrollTop();
    const range = engine.computeRange(top, viewportHeight.value);
    if (startIndex.value !== range.startIndex) startIndex.value = range.startIndex;
    if (endIndex.value !== range.endIndex) endIndex.value = range.endIndex;
    if (offsetY.value !== range.offsetY) offsetY.value = range.offsetY;
    if (totalHeight.value !== range.totalHeight) totalHeight.value = range.totalHeight;
};

const getOverscanConfig = () => {
    const base = Number.isFinite(props.overscan)
        ? Math.max(0, props.overscan)
        : 200;
    const tailCount = Number.isFinite(props.tailCount)
        ? Math.max(0, Math.floor(props.tailCount))
        : 0;
    const estimatedItemsPerScreen =
        viewportHeight.value / safeEstimateHeight;
    return {
        overscanTop: base,
        overscanBottom: base,
        maxWindow: Math.max(
            tailCount,
            Math.ceil(estimatedItemsPerScreen * 2)
        ),
    };
};

const emitPrefetchRange = () => {
    if (props.prefetchOverscan <= 0 || currentKeys.length === 0) return;
    const prefetchOverscan = Number.isFinite(props.prefetchOverscan)
        ? Math.max(0, props.prefetchOverscan)
        : 0;
    const contentTop = contentScrollTop();
    const start = engine.findIndexForOffset(
        Math.max(0, contentTop - prefetchOverscan)
    );
    const end = engine.findIndexForOffset(
        Math.min(
            engine.getTotalHeight(),
            contentTop + viewportHeight.value + prefetchOverscan
        )
    );
    if (start === lastPrefetchStart && end === lastPrefetchEnd) return;
    lastPrefetchStart = start;
    lastPrefetchEnd = end;
    emit('prefetchRange', { startIndex: start, endIndex: end });
};

const commitModelHeight = (
    anchor: Anchor | null,
    followBottom: boolean
) => {
    setCommittedTrackHeight(engine.getTotalHeight());
    if (followBottom && props.maintainBottom) {
        void nextTick(() => {
            if (
                !isDestroyed &&
                scrollMode === 'followingBottom' &&
                !isUserScrolling &&
                !smoothBottomFrame
            ) {
                scrollToBottom();
            }
        });
    } else {
        restoreAnchor(anchor);
    }
};

const preserveOrCommitModelHeight = (
    anchor: Anchor | null,
    followBottom: boolean,
    recycleRows = true
) => {
    if (isUserScrolling) {
        restoreAnchor(anchor, recycleRows);
        return;
    }
    commitModelHeight(anchor, followBottom);
};

const currentCommittedScrollHeight = () =>
    committedTrackHeight + props.paddingTop + props.paddingBottom;

const updateScrollState = (deltaY: number, isInternal: boolean) => {
    const target = container.value;
    if (!target) return;
    const viewport = viewportHeight.value || target.clientHeight;
    const bottom = target.scrollTop + viewport;
    let distance = currentCommittedScrollHeight() - bottom;
    // Keep composer clearance reachable during a streaming reply. Account for
    // the translated rows and defer contractions until momentum settles.
    if (touchScrolling && props.paddingBottom > 0 && distance <= viewport) {
        const needed = engine.getTotalHeight() - touchOffset.value;
        if (needed > committedTrackHeight) {
            setCommittedTrackHeight(needed);
            distance = currentCommittedScrollHeight() - bottom;
        }
    }
    const physicallyAtBottom = distance <= props.bottomThreshold;
    isAtBottom.value = physicallyAtBottom;

    if (!isInternal) {
        if (deltaY < -MEASUREMENT_EPSILON && distance > props.autoscrollThreshold) {
            scrollMode = 'userBrowsing';
        } else if (
            deltaY > MEASUREMENT_EPSILON &&
            physicallyAtBottom &&
            props.maintainBottom
        ) {
            scrollMode = 'followingBottom';
        }
    }
};

const emitBoundaryTransitions = (distanceFromBottom?: number) => {
    const atTopNow = latestScrollTop <= MEASUREMENT_EPSILON;
    if (atTopNow && !reachedTop) emit('reachTop');
    if (!atTopNow && latestScrollTop > 1.5) reachedTop = false;
    else if (atTopNow) reachedTop = true;

    if (isAtBottom.value && !reachedBottom) emit('reachBottom');
    const target = container.value;
    if (target) {
        const distance = distanceFromBottom ?? (
            currentCommittedScrollHeight() -
            (latestScrollTop + (viewportHeight.value || target.clientHeight))
        );
        if (distance > props.bottomThreshold + 1) reachedBottom = false;
        else if (isAtBottom.value) reachedBottom = true;
    }
};

const refreshStructuralScrollState = () => {
    if (!container.value) return;
    latestScrollTop = container.value.scrollTop;
    updateScrollState(0, true);
    emitBoundaryTransitions();
};

const finishScrolling = () => {
    if (scrollFrame) {
        scrollFrameGeneration++;
        cancelFrame(scrollFrame);
        scrollFrame = 0;
        processScrollFrame();
    }
    cancelScrollEnd();
    const endedUserControl = isUserScrolling;
    const correction = touchOffset.value;
    clearTouchOffset();
    isUserScrolling = false;
    suppressNativeScrollEndUntil = 0;
    if (container.value) {
        latestScrollTop = container.value.scrollTop;
        updateScrollState(0, true);
    }
    if (scrollMode === 'programmaticJump') {
        scrollMode =
            props.maintainBottom && isAtBottom.value
                ? 'followingBottom'
                : 'userBrowsing';
    } else if (endedUserControl) {
        scrollMode =
            props.maintainBottom && isAtBottom.value
                ? 'followingBottom'
                : 'userBrowsing';
    }
    internalScrollOwner = null;
    internalScrollTarget = null;
    const modelHeight = engine.getTotalHeight();
    const hasUncommittedLayout =
        Math.abs(committedTrackHeight - modelHeight) >=
        MEASUREMENT_EPSILON;
    if (correction && scrollMode !== 'followingBottom') {
        setCommittedTrackHeight(modelHeight);
        applyScrollTop(latestScrollTop + correction, 'compensation');
        updateRange();
    } else if (hasUncommittedLayout) {
        const shouldFollow =
            props.maintainBottom && scrollMode === 'followingBottom';
        commitModelHeight(shouldFollow ? null : captureModelAnchor(), shouldFollow);
    }
    refreshStructuralScrollState();
};

const cancelScrollEnd = () => {
    scrollEndGeneration++;
    if (userScrollEndTimeout) clearTimeout(userScrollEndTimeout);
    userScrollEndTimeout = null;
};

const scheduleScrollEnd = () => {
    cancelScrollEnd();
    const generation = scrollEndGeneration;
    userScrollEndTimeout = setTimeout(() => {
        userScrollEndTimeout = null;
        if (isTouchActive) return;
        if (!touchScrolling) {
            finishScrolling();
            return;
        }
        // A long task (an image decode, a big render) can hold back scroll
        // events past this delay while a native fling is still moving, and
        // finishing writes scrollTop, which stops it. Confirm over a frame.
        const top = latestScrollTop;
        requestFrame(() => {
            if (generation !== scrollEndGeneration || isTouchActive || isDestroyed) return;
            if (container.value && Math.abs(container.value.scrollTop - top) > MEASUREMENT_EPSILON) {
                scheduleScrollEnd();
                return;
            }
            finishScrolling();
        });
    }, USER_SCROLL_END_DELAY);
};

const processScrollFrame = () => {
    scrollFrame = 0;
    const target = container.value;
    if (!target || isDestroyed) return;
    latestScrollTop = target.scrollTop;
    const deltaY = latestScrollTop - processedScrollTop;
    const isInternal = isInternalScroll(latestScrollTop);
    if (!isInternal) {
        internalScrollOwner = null;
        internalScrollTarget = null;
    }

    if (!isInternal && Math.abs(deltaY) > MEASUREMENT_EPSILON) {
        isUserScrolling = true;
    }
    if (internalScrollTarget !== null && Math.abs(latestScrollTop - internalScrollTarget) < 1) {
        if (internalScrollOwner !== 'jump') {
            internalScrollOwner = null;
            internalScrollTarget = null;
        }
    }

    updateScrollState(deltaY, isInternal);
    updateRange();
    emitPrefetchRange();
    if (slots.__debug) debugScrollTop.value = latestScrollTop;
    emit('scroll', {
        scrollTop: latestScrollTop,
        scrollHeight: Math.max(
            Math.round(currentCommittedScrollHeight()),
            viewportHeight.value
        ),
        clientHeight: viewportHeight.value,
        isAtBottom: isAtBottom.value,
    });
    emitBoundaryTransitions();
    processedScrollTop = latestScrollTop;
    if (isUserScrolling || internalScrollOwner === 'jump') scheduleScrollEnd();
};

const scheduleScrollFrame = () => {
    if (scrollFrame || isDestroyed) return;
    const generation = ++scrollFrameGeneration;
    scrollFrame = requestFrame(() => {
        if (generation !== scrollFrameGeneration) return;
        processScrollFrame();
    });
};

const onScroll = () => {
    if (!container.value) return;
    // Classify native movement before queued viewport/row work can follow.
    const top = container.value.scrollTop;
    if (
        !scrollFrame && internalScrollOwner === 'bottom' && !internalScrollSmooth &&
        isInternalScroll(top) && Math.abs(top - processedScrollTop) < 1
    ) {
        // An unchanged bottom-following range already processed this write.
        latestScrollTop = processedScrollTop = top;
        internalScrollOwner = null;
        internalScrollTarget = null;
        return;
    }
    const deltaY = top - latestScrollTop;
    if (!isInternalScroll(top) && Math.abs(deltaY) > MEASUREMENT_EPSILON) {
        internalScrollOwner = null;
        internalScrollTarget = null;
        isUserScrolling = true;
        if (deltaY < 0) updateScrollState(deltaY, false);
    }
    // Keep the correction constant: tapering it multiplies native movement
    // as tall rows enter the window. Only transfer it to the scrollport
    // when we are within two scroll steps of exhausting the old track.
    const offset = touchOffset.value;
    if (offset > 0 && top <= MEASUREMENT_EPSILON) {
        // A direct jump or iOS rubber-band has already reached the top.
        touchOffset.value = 0;
    } else if (offset > MEASUREMENT_EPSILON && deltaY < 0 && top <= -2 * deltaY) {
        // Swap translation for the same amount of scroll before paint.
        // Keep touch tracking active for further measurements in this fling.
        setCommittedTrackHeight(engine.getTotalHeight());
        touchOffset.value = 0;
        applyScrollTop(top + offset, 'compensation');
        scheduleScrollFrame();
        return;
    } else if (offset < 0 && top + offset < 0) {
        // A shrinking row must not leave blank space above the first message.
        touchOffset.value = -Math.max(0, top);
    }
    latestScrollTop = top;
    scheduleScrollFrame();
};

const onUserScrollStart = () => {
    if (internalScrollOwner === 'jump' || smoothBottomFrame) {
        // A cancelled smooth jump can emit more than one stale scrollend.
        // Ignore all of them until the user-gesture fallback owns completion.
        suppressNativeScrollEndUntil = Date.now() + USER_SCROLL_END_DELAY;
    }
    cancelSmoothBottom();
    isUserScrolling = true;
    internalScrollOwner = null;
    internalScrollTarget = null;
    jumpGeneration++;
    if (!isAtBottom.value) scrollMode = 'userBrowsing';
    cancelResetFrames();
    scheduleScrollEnd();
};

let stopWheel: (() => void) | undefined;

// A following write must see wheel intent before native clamping. No default
// action is cancelled, and lists that do not follow keep a passive listener.
const syncWheel = () => {
    stopWheel?.();
    stopWheel = undefined;
    const target = container.value;
    if (!target) return;
    target.addEventListener('wheel', onUserScrollStart, {
        passive: !props.maintainBottom,
    });
    stopWheel = () => target.removeEventListener('wheel', onUserScrollStart);
};

// A touch reports its end to the element it started on, even once that element
// has left the document and can no longer bubble to the list. Images finishing
// a load and streamed text replace nodes under a resting finger, so listen on
// the target itself. Otherwise the gesture never ends and the list stops
// committing row heights until the next touch.
const touchTargets = new Set<EventTarget>();
const releaseTouchTargets = () => {
    for (const target of touchTargets) {
        target.removeEventListener('touchend', onTouchEnd);
        target.removeEventListener('touchcancel', onTouchEnd);
    }
    touchTargets.clear();
};

const onTouchStart = (event: TouchEvent) => {
    const target = event.target;
    if (target && !touchTargets.has(target)) {
        touchTargets.add(target);
        target.addEventListener('touchend', onTouchEnd, { passive: true });
        target.addEventListener('touchcancel', onTouchEnd, { passive: true });
    }
    isTouchActive = true;
    touchScrolling = true;
    onUserScrollStart();
};

const onTouchEnd = (event: Event) => {
    // Lifting one of two fingers leaves the other holding the list.
    const touches = Array.from((event as Partial<TouchEvent>).touches ?? []);
    if (touches.some((touch) => touchTargets.has(touch.target))) return;
    releaseTouchTargets();
    if (!isTouchActive) return;
    isTouchActive = false;
    if (isUserScrolling || internalScrollOwner === 'jump') scheduleScrollEnd();
};

const onKeyDown = (event: KeyboardEvent) => {
    if (
        ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(
            event.key
        )
    ) {
        onUserScrollStart();
    }
};

const onNativeScrollEnd = () => {
    if (smoothBottomFrame) return;
    if (isTouchActive) return;
    if (isUserScrolling && Date.now() < suppressNativeScrollEndUntil) return;
    if (!scrollFrame && !isUserScrolling && internalScrollOwner !== 'jump') return;
    finishScrolling();
};

type ItemRefValue = Element | ComponentPublicInstance | null;
const itemElements = new Map<ItemKey, HTMLElement>();
const itemRefSetters = new Map<ItemKey, (el: ItemRefValue) => void>();

const setItemRef = (_index: number, item: T) => {
    const key = getItemKey(item);
    const cached = itemRefSetters.get(key);
    if (cached) return cached;

    const setter = (value: ItemRefValue) => {
        if (value) {
            const element = (
                value instanceof Element
                    ? value
                    : (value as ComponentPublicInstance).$el
            ) as HTMLElement;
            const previous = itemElements.get(key);
            if (previous === element) return;
            if (previous) resizeObserverManager.unobserve(previous);
            itemElements.set(key, element);
            if (observationFrame) pendingObservations.set(key, element);
            else observeRow(key, element);
        } else {
            const previous = itemElements.get(key);
            if (previous) resizeObserverManager.unobserve(previous);
            pendingObservations.delete(key);
            itemElements.delete(key);
            itemRefSetters.delete(key);
        }
    };
    itemRefSetters.set(key, setter);
    return setter;
};

// Defer observing rows mounted during compensation to the next frame.
// Observing them in the current delivery cycle creates skipped notifications
// at the same depth and a ResizeObserver loop.
const pendingObservations = new Map<ItemKey, HTMLElement>();
let observationFrame = 0;
const observePendingRows = () => {
    observationFrame = 0;
    for (const [key, element] of pendingObservations) {
        if (isDestroyed || itemElements.get(key) !== element) continue;
        observeRow(key, element);
    }
    pendingObservations.clear();
};

const observeRow = (key: ItemKey, element: HTMLElement) => {
    resizeObserverManager.observe(element, (entry) => {
        const height =
            entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height;
        if (height === 0 && !isRendered()) return;
        queueUpdate(key, height);
        // Compensate geometry now; normally recycle on the next frame.
        // Large contractions also refill the range before paint.
        if (!observerFlushPending) {
            observerFlushPending = true;
            queueMicrotask(() => {
                observerFlushPending = false;
                flushUpdates(false);
            });
        }
    });
};

const pendingUpdates = new Map<ItemKey, number>();
let isUpdatePending = false;
let measurementFrame = 0;
let observerFlushPending = false;
let layoutSettlementPending = false;
let smoothBottomFrame = 0;

const cancelSmoothBottom = () => {
    cancelFrame(smoothBottomFrame);
    smoothBottomFrame = 0;
    internalScrollSmooth = false;
};

const scheduleLayoutSettlement = () => {
    if (layoutSettlementPending) return;
    layoutSettlementPending = true;
    void nextTick(() => {
        layoutSettlementPending = false;
        if (!isDestroyed) settleLayout(contentGeneration);
    });
};

const queueUpdate = (key: ItemKey, rawHeight: number) => {
    const height = quantizeHeight(rawHeight);
    const previous = heightByKey.get(key);
    if (
        previous !== undefined &&
        Math.abs(previous - height) < MEASUREMENT_EPSILON
    ) {
        return;
    }
    pendingUpdates.set(key, height);
    if (!isUpdatePending) {
        isUpdatePending = true;
        measurementFrame = requestFrame(() => flushUpdates());
    }
};

const flushUpdates = (recycleRows = true) => {
    cancelFrame(measurementFrame);
    measurementFrame = 0;
    isUpdatePending = false;
    if (pendingUpdates.size === 0 || isDestroyed) return;
    const shouldFollow =
        props.maintainBottom &&
        scrollMode === 'followingBottom' &&
        !isUserScrolling;
    // ResizeObserver runs after layout. Capture from the old engine model so
    // an above-viewport resize restores the position from before that layout.
    const anchor = shouldFollow ? null : captureModelAnchor();
    const previousHeight = engine.getTotalHeight();
    let changed = false;
    for (const [key, height] of pendingUpdates) {
        const index = indexByKey.get(key);
        if (index === undefined) continue;
        const previous = heightByKey.get(key);
        if (
            previous !== undefined &&
            Math.abs(previous - height) < MEASUREMENT_EPSILON
        ) {
            continue;
        }
        heightByKey.set(key, height);
        engine.setHeight(index, height);
        changed = true;
    }
    pendingUpdates.clear();
    if (!changed) return;
    const pinBottom = !recycleRows && shouldFollow && !smoothBottomFrame;
    const previousStart = startIndex.value;
    const previousEnd = endIndex.value;
    if (recycleRows || pinBottom) {
        updateRange();
    } else {
        offsetY.value = engine.getOffsetForIndex(startIndex.value);
        totalHeight.value = engine.getTotalHeight();
    }
    if (!recycleRows && slice.value) {
        slice.value.style.transform = `translateY(${offsetY.value + props.paddingTop - touchOffset.value}px)`;
    }
    if (pinBottom) {
        const wasAtBottom = isAtBottom.value;
        const wasScrollable = Math.round(currentCommittedScrollHeight()) > viewportHeight.value;
        setCommittedTrackHeight(engine.getTotalHeight());
        const scrollHeight = currentCommittedScrollHeight();
        applyScrollTop(scrollHeight, 'bottom');
        isAtBottom.value = true;
        const isScrollable = Math.round(scrollHeight) > viewportHeight.value;
        const rangeChanged = previousStart !== startIndex.value || previousEnd !== endIndex.value;
        if (rangeChanged && !observationFrame) observationFrame = requestFrame(observePendingRows);
        if (rangeChanged || !wasAtBottom || wasScrollable !== isScrollable) {
            scheduleScrollFrame();
        } else if (!scrollFrame) {
            processedScrollTop = latestScrollTop;
            emitPrefetchRange();
            if (slots.__debug) debugScrollTop.value = latestScrollTop;
        }
        emitBoundaryTransitions(0);
        return;
    }
    if (!recycleRows) scheduleScrollFrame();
    preserveOrCommitModelHeight(anchor, shouldFollow, recycleRows);
    // A large contraction can expose space beyond the old mounted window.
    // Fill it before paint, after restoring the anchor against the new model.
    // Newly mounted rows defer observation, so this cannot extend RO delivery.
    if (
        !recycleRows &&
        previousHeight - engine.getTotalHeight() > getOverscanConfig().overscanBottom
    ) {
        if (!observationFrame) observationFrame = requestFrame(observePendingRows);
        updateRange();
    }
    refreshStructuralScrollState();
};

const pruneHeightCache = (keys: readonly ItemKey[]) => {
    if (heightByKey.size === 0 && itemRefSetters.size === 0) return;
    const retained = new Set(keys);
    for (const key of heightByKey.keys()) {
        if (!retained.has(key)) heightByKey.delete(key);
    }
    for (const key of itemRefSetters.keys()) {
        if (retained.has(key)) continue;
        const element = itemElements.get(key);
        if (element) resizeObserverManager.unobserve(element);
        itemElements.delete(key);
        itemRefSetters.delete(key);
    }
};

const replaceCurrentKeys = (keys: ItemKey[]) => {
    // Adopt the newly built array without passing one argument per row.
    currentKeys = keys;
    rebuildIndex();
};

const reconcileAll = (
    items: readonly T[],
    clearMeasurements = false,
    watchedKeys?: ItemKey[]
) => {
    const shouldFollow =
        props.maintainBottom && scrollMode === 'followingBottom' && !isUserScrolling;
    const anchor = shouldFollow ? null : captureAnchor();
    const keys = watchedKeys ?? items.map(getItemKey);
    if (clearMeasurements) heightByKey.clear();
    pruneHeightCache(keys);
    engine.replaceHeights(
        keys.map((key) => heightByKey.get(key) ?? NaN),
        estimatesFor(items)
    );
    replaceCurrentKeys(keys);
    updateRange();
    lastPrefetchStart = -1;
    emitPrefetchRange();
    if (isMounted) {
        // A reused key in a new epoch must not pull browsing away from the top.
        preserveOrCommitModelHeight(clearMeasurements ? null : anchor, shouldFollow);
        refreshStructuralScrollState();
        if (shouldFollow && !clearMeasurements) settleLayout(contentGeneration);
    }
};

const truncateKeys = (count: number) => {
    // For large cuts, rebuild from the smaller prefix instead of deleting
    // most of the index one key at a time.
    if (currentKeys.length - count > count) {
        currentKeys.length = count;
        rebuildIndex();
        for (const cache of [heightByKey, pendingUpdates, pendingObservations]) {
            for (const key of cache.keys()) {
                if (!indexByKey.has(key)) cache.delete(key);
            }
        }
        for (const [key, setter] of itemRefSetters) {
            if (!indexByKey.has(key)) setter(null);
        }
        return;
    }

    // Retained indices don't move. Use the row's normal unmount cleanup
    // to release its observer, pending observation, element and ref setter.
    for (let index = count; index < currentKeys.length; index++) {
        const key = currentKeys[index];
        indexByKey.delete(key);
        heightByKey.delete(key);
        pendingUpdates.delete(key);
        itemRefSetters.get(key)?.(null);
    }
    currentKeys.length = count;
};

const appendItems = (items: readonly T[], from: number) => {
    const shouldFollow =
        props.maintainBottom && scrollMode === 'followingBottom' && !isUserScrolling;
    const anchor = shouldFollow ? null : captureAnchor();
    for (let index = from; index < items.length; index++) {
        const key = getItemKey(items[index]);
        currentKeys.push(key);
        indexByKey.set(key, index);
    }
    engine.setCount(items.length, estimatesFor(items, from));
    updateRange();
    lastPrefetchStart = -1;
    emitPrefetchRange();
    if (isMounted) {
        preserveOrCommitModelHeight(anchor, shouldFollow);
        refreshStructuralScrollState();
    }
};

const prependItems = async (items: readonly T[], count: number, generation: number) => {
    // Do not mount the production row slot a second time just to measure a
    // history page. Insert cached heights/estimates and let visible observers
    // converge without defeating virtualization or repeating slot side effects.
    const keys = new Array<ItemKey>(items.length);
    const heights = new Array<number>(count);
    for (let index = 0; index < count; index++) {
        const key = getItemKey(items[index]);
        keys[index] = key;
        heights[index] = heightByKey.get(key) ?? NaN;
    }
    if (isDestroyed || generation !== contentGeneration) return;
    const anchor = captureAnchor();
    engine.bulkInsert(0, heights, estimatesFor(items, 0, count));
    for (let index = 0; index < currentKeys.length; index++) {
        keys[count + index] = currentKeys[index];
    }
    if (engine.getCount() < items.length) {
        engine.setCount(items.length, estimatesFor(items, engine.getCount()));
    }
    for (let index = count + currentKeys.length; index < items.length; index++) {
        keys[index] = getItemKey(items[index]);
    }
    replaceCurrentKeys(keys);
    updateRange();
    lastPrefetchStart = -1;
    emitPrefetchRange();
    preserveOrCommitModelHeight(anchor, false);
    refreshStructuralScrollState();
};

const syncItems = async (watchedKeys?: ItemKey[]) => {
    const generation = ++contentGeneration;
    const items = props.items;
    const nextCount = items.length;
    const oldCount = currentKeys.length;

    // The content watcher will rebuild from the same props. Match Vue's
    // Object.is change check and the watcher's strict comparison for ±0.
    if (activeContentKey !== props.contentKey && !Object.is(activeContentKey, props.contentKey)) return;

    if (oldCount === 0) {
        reconcileAll(items, false, watchedKeys);
        return;
    }
    if (watchedKeys) {
        // Parent renders can replace the itemKey function without changing any
        // keys. Reconciliation here would capture already-resized DOM against
        // the old height model before ResizeObserver can compensate it.
        if (
            nextCount === oldCount &&
            watchedKeys.every((key, index) => key === currentKeys[index])
        ) return;
        reconcileAll(items, false, watchedKeys);
        return;
    }
    if (nextCount === 0) {
        pendingUpdates.clear();
        pendingObservations.clear();
        reconcileAll(items);
        return;
    }

    const oldFirst = currentKeys[0];
    const oldLast = currentKeys[oldCount - 1];
    const nextFirst = getItemKey(items[0]);
    const nextLast = getItemKey(items[nextCount - 1]);

    if (nextCount === oldCount && nextFirst === oldFirst && nextLast === oldLast) {
        return;
    }
    if (
        nextCount > oldCount &&
        nextFirst === oldFirst &&
        getItemKey(items[oldCount - 1]) === oldLast
    ) {
        appendItems(items, oldCount);
        return;
    }
    const prependCount = nextCount - oldCount;
    if (
        prependCount > 0 &&
        getItemKey(items[prependCount]) === oldFirst &&
        getItemKey(items[prependCount + oldCount - 1]) === oldLast
    ) {
        await prependItems(items, prependCount, generation);
        return;
    }
    if (
        nextCount < oldCount &&
        nextFirst === oldFirst &&
        nextLast === currentKeys[nextCount - 1]
    ) {
        const anchor = captureAnchor();
        truncateKeys(nextCount);
        engine.setCount(nextCount);
        updateRange();
        lastPrefetchStart = -1;
        emitPrefetchRange();
        if (isMounted) {
            preserveOrCommitModelHeight(anchor, false);
            refreshStructuralScrollState();
        }
        return;
    }
    reconcileAll(items);
};

const cancelResetFrames = () => {
    resetGeneration++;
    cancelFrame(resetFrameOne);
    cancelFrame(resetFrameTwo);
    resetFrameOne = 0;
    resetFrameTwo = 0;
};

const scheduleInitialBottom = (cancelOnContentMutation = false) => {
    cancelResetFrames();
    const generation = resetGeneration;
    const scheduledContentGeneration = contentGeneration;
    resetFrameOne = requestFrame(() => {
        resetFrameOne = 0;
        resetFrameTwo = requestFrame(() => {
            resetFrameTwo = 0;
            if (
                generation === resetGeneration &&
                (!cancelOnContentMutation ||
                    scheduledContentGeneration === contentGeneration) &&
                !isDestroyed &&
                props.maintainBottom
            ) {
                scrollToBottom();
            }
        });
    });
};

// Measure rows mounted for new content before the browser paints them. A
// measured window can mount more estimated rows; settle those as well.
const settleLayout = (generation: number, remaining = 3) => {
    void nextTick(() => {
        if (
            isDestroyed ||
            generation !== contentGeneration ||
            isUserScrolling ||
            isTouchActive
        ) return;
        const start = startIndex.value;
        const end = endIndex.value;
        measureMountedRows(true);
        if (
            remaining > 1 &&
            (startIndex.value !== start || endIndex.value !== end)
        ) {
            settleLayout(generation, remaining - 1);
        }
    });
};

const resetForNewContent = () => {
    activeContentKey = props.contentKey;
    cancelSmoothBottom();
    contentGeneration++;
    jumpGeneration++;
    scrollFrameGeneration++;
    cancelFrame(scrollFrame);
    scrollFrame = 0;
    cancelScrollEnd();
    isUserScrolling = false;
    isTouchActive = false;
    releaseTouchTargets();
    clearTouchOffset();
    suppressNativeScrollEndUntil = 0;
    cancelResetFrames();
    pendingUpdates.clear();
    itemElements.forEach((element) => resizeObserverManager.unobserve(element));
    itemElements.clear();
    itemRefSetters.clear();
    heightByKey.clear();
    scrollMode = props.maintainBottom ? 'followingBottom' : 'userBrowsing';
    internalScrollOwner = null;
    internalScrollTarget = null;
    internalScrollSmooth = false;
    latestScrollTop = 0;
    processedScrollTop = 0;
    lastPrefetchStart = -1;
    lastPrefetchEnd = -1;
    if (container.value) container.value.scrollTop = 0;
    reconcileAll(props.items, true);
    setCommittedTrackHeight(engine.getTotalHeight());
    if (followsBottom()) scrollToBottom();
    refreshStructuralScrollState();
    settleLayout(contentGeneration);
    if (props.maintainBottom) scheduleInitialBottom();
};

const scrollToBottom = (opts: { smooth?: boolean } = {}) => {
    const element = container.value;
    if (!element) return;
    cancelSmoothBottom();
    clearTouchOffset();
    scrollMode = 'followingBottom';
    setCommittedTrackHeight(engine.getTotalHeight());
    const target = Math.max(
        0,
        currentCommittedScrollHeight() -
            (viewportHeight.value || element.clientHeight)
    );
    if (opts.smooth && typeof requestAnimationFrame === 'function' && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
        const start = element.scrollTop;
        let started: number | undefined;
        const animate = (timestamp: number) => {
            if (isDestroyed || !container.value) return;
            started ??= timestamp;
            const progress = Math.min(1, Math.max(0, (timestamp - started) / 280));
            const destination = Math.max(
                0,
                currentCommittedScrollHeight() -
                    (viewportHeight.value || container.value.clientHeight)
            );
            applyScrollTop(start + (destination - start) * (1 - (1 - progress) ** 3), 'bottom');
            internalScrollSmooth = progress < 1;
            smoothBottomFrame = progress < 1 ? requestAnimationFrame(animate) : 0;
            scheduleScrollFrame();
        };
        internalScrollSmooth = true;
        smoothBottomFrame = requestAnimationFrame(animate);
    } else {
        applyScrollTop(target, 'bottom');
    }
    scheduleScrollFrame();
};

const alignedScrollTop = (
    index: number,
    align: 'start' | 'center' | 'end',
    height: number
) => {
    let top = engine.getOffsetForIndex(index) + props.paddingTop;
    if (align === 'center') {
        top -= viewportHeight.value / 2 - height / 2;
    } else if (align === 'end') {
        top -= viewportHeight.value - height;
    }
    return Math.max(0, top);
};

const scrollToIndex = (
    index: number,
    opts: { align?: 'start' | 'center' | 'end'; smooth?: boolean } = {}
) => {
    if (
        !container.value ||
        !Number.isSafeInteger(index) ||
        index < 0 ||
        index >= props.items.length
    ) {
        return;
    }
    cancelSmoothBottom();
    clearTouchOffset();
    cancelResetFrames();
    const generation = ++jumpGeneration;
    const align = opts.align ?? 'start';
    const key = currentKeys[index];
    scrollMode = 'programmaticJump';
    setCommittedTrackHeight(engine.getTotalHeight());
    const estimatedHeight =
        heightByKey.get(key) ?? engine.getEffectiveHeight(index);
    applyScrollTop(
        alignedScrollTop(index, align, estimatedHeight),
        'jump',
        opts.smooth === true
    );
    scheduleScrollFrame();

    void nextTick(() => {
        requestFrame(() => {
            if (generation !== jumpGeneration || isDestroyed) return;
            const currentIndex = indexByKey.get(key);
            if (currentIndex === undefined) return;
            const element = itemElements.get(key);
            const measured = element?.getBoundingClientRect().height;
            if (measured && measured > 0) {
                const height = quantizeHeight(measured);
                heightByKey.set(key, height);
                engine.setHeight(currentIndex, height);
                updateRange();
                setCommittedTrackHeight(engine.getTotalHeight());
            }
            const exactHeight =
                heightByKey.get(key) ?? engine.getEffectiveHeight(currentIndex);
            applyScrollTop(
                alignedScrollTop(currentIndex, align, exactHeight),
                'jump',
                opts.smooth === true
            );
            scheduleScrollFrame();
        });
    });
};

const scrollToItemKey = (
    key: ItemKey,
    opts: { align?: 'start' | 'center' | 'end'; smooth?: boolean } = {}
) => {
    const index = indexByKey.get(key);
    if (index !== undefined) scrollToIndex(index, opts);
};
registerJumpIndex(scrollToItemKey, indexByKey);

/**
 * Capture a portable viewport memento. Consumers can retain it per workspace
 * tab and restore it after the component has been rebound to the same content.
 */
const captureScrollState = (): Or3ScrollViewState => {
    const target = container.value;
    if (target) latestScrollTop = target.scrollTop;
    const distanceFromBottom = target
        ? target.scrollHeight - (latestScrollTop + target.clientHeight)
        : Number.POSITIVE_INFINITY;
    return {
        version: 1,
        contentKey: props.contentKey,
        mode:
            distanceFromBottom <= props.bottomThreshold ? 'bottom' : 'anchor',
        anchors: captureAnchor()?.candidates.map((candidate) => ({
            key: candidate.key,
            withinItem: candidate.withinItem,
            index: candidate.index,
        })),
        scrollTop: latestScrollTop,
    };
};

/**
 * Restore the best available keyed anchor, with an absolute offset as a safe
 * fallback while rows are still being measured.
 */
const restoreScrollState = async (
    state: Or3ScrollViewState | undefined
): Promise<void> => {
    if (!state || state.version !== 1) return;
    if (state.contentKey !== props.contentKey) return;
    const expectedContentKey = props.contentKey;
    const expectedContentGeneration = contentGeneration;
    const generation = ++jumpGeneration;
    await nextTick();
    if (
        !container.value ||
        isDestroyed ||
        generation !== jumpGeneration ||
        expectedContentGeneration !== contentGeneration ||
        expectedContentKey !== props.contentKey
    ) {
        return;
    }
    if (state.mode === 'bottom') {
        scrollToBottom();
        return;
    }
    cancelSmoothBottom();
    clearTouchOffset();
    // A restored anchor is browsing intent. Cancel any scheduled bottom
    // placement and stop later layout compensation from re-claiming the
    // viewport through followingBottom.
    cancelResetFrames();
    cancelScrollEnd();
    isUserScrolling = false;
    scrollMode = 'userBrowsing';
    internalScrollOwner = null;
    internalScrollTarget = null;
    const candidates = (state.anchors ?? []).filter(
        (candidate) =>
            (typeof candidate.key === 'string' ||
                typeof candidate.key === 'number') &&
            Number.isFinite(candidate.withinItem) &&
            Number.isSafeInteger(candidate.index)
    );
    const restoredAnchor =
        candidates.length > 0 && restoreAnchor({ candidates });
    if (!restoredAnchor && Number.isFinite(state.scrollTop)) {
        applyScrollTop(state.scrollTop, 'jump');
    }
    scheduleScrollFrame();
};

const measureMountedRows = (onlyUnmeasured: boolean) => {
    for (const [key, element] of itemElements) {
        if (onlyUnmeasured && heightByKey.has(key)) continue;
        const measured = element.getBoundingClientRect().height;
        if (measured > 0) queueUpdate(key, measured);
    }
    if (isUpdatePending) flushUpdates();
    else updateRange();
};

const refreshMeasurements = () => measureMountedRows(false);

const reset = () => resetForNewContent();

let containerResizeObserver: ResizeObserver | null = null;
let viewportResizeFrame = 0;
let pendingViewportHeight = 0;

const captureLayoutChange = () => {
    const followBottom = props.maintainBottom && scrollMode === 'followingBottom';
    if (!followBottom) return { anchor: captureAnchor(), followBottom };

    // The browser may have clamped scrollTop before delivering a scroll event.
    // Keep captureAnchor's position sync without measuring rows we won't restore.
    if (currentKeys.length && container.value) latestScrollTop = container.value.scrollTop;
    return { anchor: null, followBottom };
};

const onViewportResize = (newHeight: number) => {
    if (!container.value || newHeight === viewportHeight.value) return;
    const { anchor, followBottom } = captureLayoutChange();
    viewportHeight.value = newHeight;
    updateRange();
    commitModelHeight(anchor, followBottom);
    updateScrollState(0, true);
    emitPrefetchRange();
};

onMounted(() => {
    isMounted = true;
    syncWheel();
    const target = container.value;
    if (!target) return;
    latestScrollTop = target.scrollTop;
    processedScrollTop = target.scrollTop;
    viewportHeight.value = target.clientHeight;
    if (typeof ResizeObserver !== 'undefined') {
        containerResizeObserver = new ResizeObserver((entries) => {
            const entry = entries[entries.length - 1];
            if (!entry || (entry.contentRect.height === 0 && !isRendered())) return;
            pendingViewportHeight = entry.contentRect.height;
            if (viewportResizeFrame) return;
            viewportResizeFrame = requestFrame(() => {
                viewportResizeFrame = 0;
                if (!isDestroyed) onViewportResize(pendingViewportHeight);
            });
        });
        containerResizeObserver.observe(target);
    }

    const isTestEnv = import.meta.env.MODE === 'test';
    if (import.meta.env.DEV && !isTestEnv) {
        if (viewportHeight.value === 0) {
            console.warn(
                '[or3-scroll] Container has 0 height. Please ensure the parent container has a set height or flex constraint.'
            );
        }
        if (props.estimateHeight <= 0) {
            console.warn(
                `[or3-scroll] estimateHeight must be positive. Got ${props.estimateHeight}. Falling back to 50.`
            );
        }
        const keys = new Set<ItemKey>();
        for (const item of props.items.slice(0, 100)) {
            const key = getItemKey(item);
            if (keys.has(key)) {
                console.warn(
                    `[or3-scroll] Duplicate item key detected: "${key}". Rendering behavior may be unstable.`
                );
                break;
            }
            keys.add(key);
        }
    }

    updateRange();
    setCommittedTrackHeight(engine.getTotalHeight());
    emitPrefetchRange();
    if (followsBottom() && currentKeys.length) {
        scrollToBottom();
        settleLayout(contentGeneration);
    }
    if (props.maintainBottom) scheduleInitialBottom(true);
});

onUnmounted(() => {
    isDestroyed = true;
    cancelFrame(observationFrame);
    pendingObservations.clear();
    cancelSmoothBottom();
    stopWheel?.();
    stopWheel = undefined;
    contentGeneration++;
    jumpGeneration++;
    scrollFrameGeneration++;
    cancelFrame(scrollFrame);
    scrollFrame = 0;
    cancelResetFrames();
    cancelScrollEnd();
    releaseTouchTargets();
    containerResizeObserver?.disconnect();
    cancelFrame(viewportResizeFrame);
    viewportResizeFrame = 0;
    itemElements.forEach((element) => resizeObserverManager.unobserve(element));
    itemElements.clear();
    itemRefSetters.clear();
    pendingUpdates.clear();
    cancelFrame(measurementFrame);
    measurementFrame = 0;
});

watch(
    () => {
        const items = props.items;
        return props.mutationMode === 'arbitrary'
            ? items.map(getItemKey)
            : { items, length: items.length };
    },
    (value) => void syncItems(Array.isArray(value) ? value : undefined),
    { immediate: true }
);

watch(
    () => props.rowContentRevision,
    scheduleLayoutSettlement,
    { flush: 'post' }
);

watch(
    () => props.contentKey,
    (next, previous) => {
        if (next !== previous) resetForNewContent();
    }
);

watch(
    () => [props.paddingBottom, props.paddingTop],
    () => {
        const { anchor, followBottom } = captureLayoutChange();
        commitModelHeight(anchor, followBottom);
    }
);

watch(
    () => [props.overscan, props.prefetchOverscan],
    () => {
        lastPrefetchStart = -1;
        lastPrefetchEnd = -1;
        updateRange();
        emitPrefetchRange();
    }
);

watch(
    () => props.tailCount,
    (value) => {
        engine.updateTailCount(value);
        updateRange();
    }
);

watch(
    () => props.maintainBottom,
    (enabled) => {
        syncWheel();
        if (!enabled) {
            cancelSmoothBottom();
            scrollMode = 'userBrowsing';
            return;
        }
        updateScrollState(0, true);
        scrollMode = isAtBottom.value ? 'followingBottom' : 'userBrowsing';
    }
);

watch(
    () => props.estimateHeight,
    (value, previous) => {
        if (value !== previous && import.meta.env.DEV) {
            console.warn(
                '[or3-scroll] estimateHeight is immutable after mount; reset the component to apply a new estimate.'
            );
        }
    }
);

defineExpose({
    scrollToBottom,
    scrollToIndex,
    scrollToItemKey,
    captureScrollState,
    restoreScrollState,
    refreshMeasurements,
    reset,
    isAtBottom,
});
</script>

<template>
    <div
        ref="container"
        class="or3-scroll"
        @scroll.passive="onScroll"
        @touchstart.passive="onTouchStart"
        @mousedown.passive="onUserScrollStart"
        @keydown="onKeyDown"
        @scrollend.passive="onNativeScrollEnd"
    >
        <div
            ref="track"
            class="or3-scroll-track"
            :style="{ height: currentCommittedScrollHeight() + 'px' }"
        >
            <div
                v-if="loadingHistory"
                class="or3-scroll-prepend-loading"
            >
                <slot name="prepend-loading" />
            </div>
            <div
                ref="slice"
                class="or3-scroll-slice"
                :style="{ transform: `translateY(${offsetY + paddingTop - touchOffset}px)` }"
            >
                <!-- Fixed edge elements keep rows from ever becoming the slice's
                     first or last child. Otherwise WebKit restyles and relayouts
                     the neighbouring row's whole subtree under :first-child or
                     :last-child rules whenever the window shifts. -->
                <div class="or3-scroll-edge" aria-hidden="true" />
                <template
                    v-for="(item, i) in visibleItems"
                    :key="getItemKey(item)"
                >
                    <div
                        :ref="setItemRef(startIndex + i, item)"
                        class="or3-scroll-item"
                        :data-index="startIndex + i"
                    >
                        <slot :item="item" :index="startIndex + i" />
                    </div>
                </template>
                <div class="or3-scroll-edge" aria-hidden="true" />
            </div>

            <!-- Debug Slot -->
            <slot
                v-if="$slots.__debug"
                name="__debug"
                :start-index="startIndex"
                :end-index="endIndex"
                :total-height="totalHeight"
                :scroll-top="debugScrollTop"
            />
        </div>
    </div>
</template>

<style scoped>
.or3-scroll {
    overflow-y: auto;
    overflow-anchor: none;
    height: 100%;
    width: 100%;
    position: relative;
}

.or3-scroll-track {
    position: relative;
    width: 100%;
    /* Clip wide content at the viewport, without making each row a scrollport. */
    overflow-x: clip;
}

.or3-scroll-slice {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    will-change: transform;
}

.or3-scroll-prepend-loading {
    position: absolute;
    top: 0;
    left: 0;
    width: 100%;
    z-index: 1;
}

.or3-scroll-item {
    /* Prevent margin collapse - ensures measured height matches rendered height */
    display: flow-root;
}

</style>
