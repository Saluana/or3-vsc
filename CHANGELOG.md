# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.9] - 2026-12-21

### Added

-   `estimateItemHeight` prop: an expected height per row, used until the row is
    measured. Close estimates steady the scrollbar and keep a long touch fling
    from exhausting the estimated track, which needs a mid-fling correction.

### Fixed

-   A touch now ends even if the element it started on was replaced during the
    gesture, for example by an image finishing its load or by streamed text.
    Previously the list stayed in its touch state and stopped committing row
    heights until the next touch. Lifting one of two fingers no longer ends the
    gesture either.
-   Hiding or detaching the list (`display: none`, `KeepAlive`) no longer records
    every mounted row and the viewport as 0px, which lost the reading position
    and made the list re-measure when shown again.
-   A long task during a touch fling can no longer be mistaken for the end of
    the scroll, which wrote `scrollTop` and stopped native momentum.

## [0.1.8] - 2026-12-21

### Fixed

-   Prevent upward touch scrolling from accelerating when tall images are
    measured for the first time. Keep the first message reachable.

## [0.1.7] - 2026-12-19

### Fixed

-   Keep the first row reachable when images grow during a touch scroll.
    Release position corrections at the top without interrupting momentum.
-   Keep the last row and bottom padding reachable during streaming replies.
-   Settle dynamic row heights before paint and avoid redundant layout work
    while scrolling or streaming. Smooth navigation follows a growing list
    and yields to user input.

## [0.1.6] - 2026-10-30

### Fixed

-   The slice renders an empty `.or3-scroll-edge` element before and after the
    rows, so a row is never the slice's first or last child. When the window
    shifted, WebKit restyled and relaid out the whole neighbouring row under
    `:first-child`/`:last-child` rules (including utility rules such as
    `space-y-*`), which left newly scrolled-in rows blank during fast iOS flings.

## [0.1.5] - 2026-10-29

### Changed

-   A list following its bottom (`maintainBottom`) computes its render window
    from the bottom instead of the current offset. Content resets, wholesale
    item replacement and mount pin to the bottom and mount the tail rows
    directly, instead of rendering the head of a long list first and jumping
    to the bottom a frame later. Rows mounted for new content are measured
    before the browser paints them (at most three settling passes). Smooth
    scrolling, active user input and browsing lists keep the offset window.

### Fixed

-   Row measurements and viewport resizes are applied on the next animation
    frame, coalesced to the latest value, instead of inside ResizeObserver
    delivery. Recycled rows no longer trigger "ResizeObserver loop completed
    with undelivered notifications". Pending frames are cancelled on unmount.
-   An instant programmatic scroll owns only the scroll event at its target.
    Upward native movement after it is classified as browsing immediately, so
    queued viewport work can no longer pull a user who started scrolling back
    to the bottom. Bottom following also skips while the user is scrolling.
-   With `maintainBottom` enabled, the wheel listener is non-passive so wheel
    intent is recorded before a following write can displace a wheel jump. No
    default action is cancelled; lists without bottom following stay passive.

### Removed

-   The internal hidden measurement pool and its unused `measureItems` helper.
    Neither was reachable through the public API.

## [0.1.3] - 2026-09-12

### Fixed

-   `restoreScrollState` now restores an anchor as browsing intent and cancels
    pending bottom placement, so a later row resize can no longer snap the
    viewport back to the bottom.

## [0.1.2] - 2026-09-12

### Added

-   `rowContentRevision` prop. Increment it after replacing an item in place at
    a stable key (for example, a streaming chat tail) to refresh mounted row
    content without replacing `items`, reconciling keys, or resetting
    measurements.
-   `captureScrollState` and `restoreScrollState` methods for portable, keyed
    viewport mementos.

### Changed

-   Modernizes the Node 24 toolchain and CI setup.

## [0.1.0] - 2026-07-27

### Changed

-   Promotes the tested 0.1.0 release-candidate line to a stable release.

### Added

-   Keyed arbitrary-mutation reconciliation, content epochs, media prefetching,
    and explicit bottom-following, browsing, jump, and layout-compensation modes.

### Fixed

-   Hardens SSR imports, dynamic-height compensation, cancellable jumps,
    mutation handling, virtualizer input validation, and browsing anchors.

## [0.1.0-rc.3] - 2026-07-21

### Fixed

-   Settles superseded and target-resolved history jumps even when their
    history loader remains pending, including in-place list mutations.
-   Keeps virtual ranges aligned with top padding and re-registers same-key
    measurements when `contentKey` changes.
-   Freezes committed scrollbar height for the complete active browsing gesture
    and refreshes boundary state after structural mutations.
-   Validates virtualizer indices, counts, and heights so invalid public input
    cannot hang or poison Fenwick prefix sums.
-   Correctly builds Fenwick trees from value arrays shorter than their capacity
    and releases stale high-water capacity before small arbitrary rebuilds.

### Documentation

-   Documents the exported stylesheet path and the complete prefetch,
    reconciliation, content epoch, event, and reset APIs.

## [0.1.0-rc.2] - 2026-07-21

### Fixed

-   Preserves the visible row and within-row offset during height compensation
    when the virtual track uses top padding, preventing repeated late media
    measurements from walking a browsing viewport toward the top.

## [0.1.0-rc.1] - 2026-07-20

### Added

-   Keyed arbitrary-mutation reconciliation and `contentKey` epochs.
-   Independent `prefetchOverscan` and `prefetchRange` media warming API.
-   Explicit bottom-following, browsing, jump, and layout-compensation modes.

### Changed

-   Geometrically grows virtualizer storage while clearing truncated values.
-   Coalesces native scroll processing and public scroll events per frame.
-   Commits track height without moving the visible keyed anchor while browsing.
-   Makes keyed jumps cancellable and preserves numeric keys and alignment.

### Fixed

-   Package imports no longer construct `ResizeObserver` during SSR.
-   Observer registration is stable for an existing item element.
-   Tail window capping cannot remove rows required by the viewport.
-   Boundary events use crossing semantics with subpixel hysteresis.

## [0.0.2] - 2025-11-22

### Improved

-   **Smart Auto-Scroll**: Implemented directional locking logic for natural chat behavior.
    -   **Breaking Free**: Scrolling UP uses a tight `autoscrollThreshold` (default 10px) to allow easy escape from the bottom.
    -   **Re-Locking**: Scrolling DOWN uses the `bottomThreshold` (default 3px) to re-engage the lock without needing to hit the absolute bottom.
-   **Jank-Free Updates**: Switched scroll correction from `requestAnimationFrame` to `queueMicrotask`. This eliminates 1-frame visual glitches ("shake") during rapid content updates by applying corrections within the same frame as layout shifts.
-   **Stale State Fix**: Fixed a race condition where the scroller read stale DOM heights during updates. Now uses the virtualizer's calculated height for immediate and accurate state updates.

### Changed

-   **Props**:
    -   Added `autoscrollThreshold` prop (default `10`).
    -   Changed default `bottomThreshold` from `50` to `3` to prevent aggressive re-locking when reading near the bottom.

## [0.0.1] - 2024-11-22

### Added

-   Initial release of or3-scroll
-   Bottom-anchored virtual scrolling for chat interfaces
-   Dynamic height measurement with ResizeObserver
-   Prepend support for loading history
-   Hidden measurement pool for accurate scroll offsets
-   Asymmetric overscan for optimized rendering
-   Jump-to-message composable with history loading
-   Tail rendering optimization with maxWindow constraint
-   Viewport resize handling for mobile keyboards
-   TypeScript support with full type definitions

### Features

-   `Or3Scroll` component with Vue 3 composition API
-   `useScrollJump` composable for navigation
-   `VirtualizerEngine` for efficient virtual scrolling
-   FenwickTree (Binary Indexed Tree) for O(log n) prefix sums
-   ResizeObserver-based measurement system
-   Comprehensive test suite with 79 tests

### Documentation

-   Complete README with API reference
-   Usage examples for common patterns
-   Troubleshooting guide
-   Performance tips and caveats
