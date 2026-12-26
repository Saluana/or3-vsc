// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { markRaw, nextTick, reactive } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { VirtualizerEngine } from '../../core/virtualizer';
import Or3Scroll from '../Or3Scroll.vue';

const { observeMock, unobserveMock } = vi.hoisted(() => ({
    observeMock: vi.fn(),
    unobserveMock: vi.fn(),
}));

vi.mock('../../measurement/observer', () => ({
    resizeObserverManager: {
        observe: observeMock,
        unobserve: unobserveMock,
    },
}));

vi.spyOn(window.HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(200);
vi.spyOn(window.Element.prototype, 'clientHeight', 'get').mockReturnValue(200);
Object.defineProperty(window.HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    value: 0,
    writable: true,
});

const items = Array.from({ length: 100 }, (_, id) => ({ id, text: `${id}` }));

describe('Or3Scroll hardening behavior', () => {
    beforeEach(() => vi.clearAllMocks());

    it('syncs a clamped position without reading anchor rects during bottom follow', async () => {
        let resize!: (height: number) => void;
        vi.stubGlobal('ResizeObserver', class {
            constructor(callback: ResizeObserverCallback) {
                resize = (height) => callback(
                    [{ contentRect: { height } } as ResizeObserverEntry],
                    this
                );
            }
            observe = vi.fn();
            unobserve = vi.fn();
            disconnect = vi.fn();
        });
        const wrapper = mount(Or3Scroll, {
            props: {
                items, itemKey: 'id' as never, estimateHeight: 50,
                maintainBottom: true, prefetchOverscan: 25,
            },
            attachTo: document.body,
        });
        const element = wrapper.get('.or3-scroll').element as HTMLElement;
        const rect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
        try {
            await flushPromises();
            rect.mockClear().mockImplementation(function (this: HTMLElement) {
                const height = this === element ? 350 : 50;
                return { top: 0, height, bottom: height } as DOMRect;
            });
            expect(element.scrollTop).toBe(4800);
            element.dispatchEvent(new WheelEvent('wheel', { deltaY: -10 }));
            // The viewport grew before the native scroll event was delivered.
            Object.defineProperty(element, 'clientHeight', { value: 350 });
            element.scrollTop = 4650;
            resize(350);
            await flushPromises();
            expect(wrapper.emitted('prefetchRange')?.slice(-1)[0]?.[0]).toEqual({
                startIndex: 92, endIndex: 99,
            });
            await wrapper.setProps({ paddingBottom: 50 });
            await flushPromises();
            expect(element.scrollTop).toBe(4650);
            expect(rect).not.toHaveBeenCalled();

            element.scrollTop = 1000;
            element.dispatchEvent(new Event('scroll'));
            await wrapper.setProps({ paddingTop: 10 });
            await flushPromises();
            expect(rect.mock.contexts).toContain(element);
            expect(rect.mock.contexts.some((node) => node !== element)).toBe(true);
        } finally {
            rect.mockRestore();
            wrapper.unmount();
            vi.unstubAllGlobals();
        }
    });

    it('emits a prefetch range without mounting prefetched rows', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items,
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 0,
                prefetchOverscan: 5500,
                maintainBottom: false,
            },
            attachTo: document.body,
        });
        await nextTick();

        const events = wrapper.emitted('prefetchRange');
        expect(events?.[events.length - 1]?.[0]).toEqual({
            startIndex: 0,
            endIndex: 99,
        });
        expect(wrapper.findAll('.or3-scroll-item').length).toBeLessThan(10);
        wrapper.unmount();
    });

    it('coalesces native scroll work to the latest position in one frame', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items,
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 0,
                maintainBottom: false,
            },
            attachTo: document.body,
        });
        const element = wrapper.find('.or3-scroll').element as HTMLElement;

        for (const top of [100, 200, 300]) {
            element.scrollTop = top;
            element.dispatchEvent(new Event('scroll'));
        }
        await nextTick();

        expect(wrapper.emitted('scroll')).toHaveLength(1);
        expect(wrapper.emitted('scroll')?.[0]?.[0]).toMatchObject({
            scrollTop: 300,
        });
        wrapper.unmount();
    });

    it('observes rows while scrolling in either direction and settles without reading row rects', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items,
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 0,
                maintainBottom: false,
            },
            attachTo: document.body,
        });
        await flushPromises();
        const element = wrapper.find('.or3-scroll').element as HTMLElement;
        element.getBoundingClientRect = () =>
            ({ top: 0, bottom: 200, height: 200 }) as DOMRect;
        const readRowRect = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
        const readScrollHeight = vi.spyOn(element, 'scrollHeight', 'get');
        try {
            for (const [top, index, committedHeight] of [
                [1_000, 20, 5_025],
                [500, 10, 5_050],
            ]) {
                element.scrollTop = top;
                element.dispatchEvent(new Event('scroll'));
                await flushPromises();

                const row = wrapper.get(`[data-index="${index}"]`).element;
                const observation = observeMock.mock.calls.find(([observed]) => observed === row);
                expect(observation).toBeDefined();
                observation?.[1]({ borderBoxSize: [{ blockSize: 75 }] });
                await flushPromises();

                element.dispatchEvent(new Event('scrollend'));
                await flushPromises();

                expect(wrapper.get('.or3-scroll-track').attributes('style')).toContain(
                    `height: ${committedHeight}px`
                );
                expect(element.scrollTop).toBe(top);
                expect(readRowRect).not.toHaveBeenCalled();
            }
            expect(readScrollHeight).not.toHaveBeenCalled();
            expect(wrapper.emitted('scroll')?.[0]?.[0]).toMatchObject({
                scrollTop: 1_000,
                scrollHeight: 5_000,
            });
        } finally {
            readRowRect.mockRestore();
            readScrollHeight.mockRestore();
            wrapper.unmount();
        }
    });

    it('ignores fractional public scroll indices', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items,
                itemKey: 'id' as never,
                estimateHeight: 50,
                maintainBottom: false,
            },
            attachTo: document.body,
        });
        await nextTick();

        (wrapper.vm as unknown as {
            scrollToIndex: (index: number) => void;
        }).scrollToIndex(0.5);

        expect((wrapper.find('.or3-scroll').element as HTMLElement).scrollTop).toBe(0);
        wrapper.unmount();
    });

    it('emits boundary events once per crossing with hysteresis', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items,
                itemKey: 'id' as never,
                maintainBottom: false,
            },
            attachTo: document.body,
        });
        const element = wrapper.find('.or3-scroll').element as HTMLElement;

        element.dispatchEvent(new Event('scroll'));
        await nextTick();
        element.dispatchEvent(new Event('scroll'));
        await nextTick();
        expect(wrapper.emitted('reachTop')).toHaveLength(1);

        element.scrollTop = 2;
        element.dispatchEvent(new Event('scroll'));
        await nextTick();
        element.scrollTop = 0;
        element.dispatchEvent(new Event('scroll'));
        await nextTick();
        expect(wrapper.emitted('reachTop')).toHaveLength(2);
        wrapper.unmount();
    });

    it('reads offscreen arbitrary keys once and skips reconciliation for recreated keys', async () => {
        const rows = reactive(items.map(({ id }) => ({ meta: { id } })));
        let reads = 0;
        const key = (row: typeof rows[number]) => {
            if (row.meta.id === 80) reads++;
            return row.meta.id;
        };
        const estimate = vi.fn(() => 50);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: rows,
                itemKey: key as never,
                mutationMode: 'arbitrary',
                estimateItemHeight: estimate,
                maintainBottom: false,
                overscan: 0,
            },
            attachTo: document.body,
        });
        try {
            await nextTick();
            expect(reads).toBe(1);
            reads = 0;
            estimate.mockClear();
            await wrapper.setProps({
                items: rows.slice(),
                itemKey: ((row: typeof rows[number]) => key(row)) as never,
                rowContentRevision: 1,
            });
            expect(reads).toBe(1);
            expect(estimate).not.toHaveBeenCalled();

            reads = 0;
            rows[85].meta.id = 185;
            await nextTick();
            expect(reads).toBe(1);
            expect(estimate).toHaveBeenCalledTimes(rows.length);
            const list = wrapper.get('.or3-scroll').element as HTMLElement;
            const api = wrapper.vm as unknown as { scrollToItemKey(key: number): void };
            api.scrollToItemKey(85);
            await nextTick();
            expect(list.scrollTop).toBe(0);
            api.scrollToItemKey(185);
            await nextTick();
            expect(list.scrollTop).toBe(4250);

            await wrapper.setProps({
                itemKey: ((row: typeof rows[number]) => row.meta.id + 1000) as never,
            });
            api.scrollToItemKey(1010);
            await nextTick();
            expect(list.scrollTop).toBe(500);
        } finally {
            wrapper.unmount();
        }
    });

    it('reconciles measured heights by key after a middle reorder', async () => {
        const initial = items.slice(0, 6);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: initial,
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 1000,
                maintainBottom: false,
                mutationMode: 'arbitrary',
            },
            attachTo: document.body,
        });
        await nextTick();
        const measuredIndexOne = observeMock.mock.calls.find(
            ([element]) => (element as HTMLElement).dataset.index === '1'
        );
        expect(measuredIndexOne).toBeTruthy();
        measuredIndexOne?.[1]({
            borderBoxSize: [{ blockSize: 90 }],
        } as unknown as ResizeObserverEntry);
        await nextTick();

        await wrapper.setProps({
            items: [initial[0], initial[2], initial[3], initial[4], initial[1], initial[5]],
        });
        await nextTick();
        (wrapper.vm as unknown as {
            scrollToItemKey: (key: number) => void;
        }).scrollToItemKey(3);
        await nextTick();

        expect((wrapper.find('.or3-scroll').element as HTMLElement).scrollTop).toBe(100);
        wrapper.unmount();
    });

    it('skips retained keys only when both pruning caches are empty', () => {
        const wrapper = mount(Or3Scroll, {
            props: { items: [], itemKey: 'id' as never },
        });
        // Isolate pruning from Vue's later ref cleanup on unmount.
        const { pruneHeightCache, heightByKey, setItemRef } = wrapper.vm as unknown as {
            pruneHeightCache: (keys: number[]) => void;
            heightByKey: Map<number, number>;
            setItemRef: (index: number, item: { id: number }) => (el: HTMLElement) => void;
        };
        try {
            const keys = [1];
            const readKey = vi.fn(() => 1);
            Object.defineProperty(keys, 0, { get: readKey });
            pruneHeightCache(keys);
            expect(readKey).not.toHaveBeenCalled();

            heightByKey.set(1, 60);
            heightByKey.set(2, 80);
            pruneHeightCache(keys);
            expect([...heightByKey]).toEqual([[1, 60]]);
            heightByKey.clear();

            const keep = setItemRef(0, { id: 1 });
            const drop = setItemRef(1, { id: 2 });
            const row = document.createElement('div');
            drop(row);
            pruneHeightCache(keys);
            expect(unobserveMock).toHaveBeenCalledWith(row);
            expect(setItemRef(0, { id: 1 })).toBe(keep);
            expect(setItemRef(1, { id: 2 })).not.toBe(drop);
        } finally {
            wrapper.unmount();
        }
    });

    it('keeps stable measurements across replacement and forgets dropped keys', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items: [{ id: 1 }, { id: 2 }],
                itemKey: 'id' as never,
                estimateHeight: 50,
                maintainBottom: false,
            },
        });
        try {
            await flushPromises();
            const row = wrapper.get('[data-index="0"]').element;
            const observation = observeMock.mock.calls.find(([el]) => el === row);
            observation?.[1]({ borderBoxSize: [{ blockSize: 80 }] });
            await flushPromises();
            const track = () => wrapper.get('.or3-scroll-track').attributes('style');
            expect(track()).toContain('height: 130px');
            await wrapper.setProps({ items: [{ id: 3 }, { id: 1 }] });
            expect(track()).toContain('height: 130px');
            await wrapper.setProps({ items: [{ id: 3 }] });
            await wrapper.setProps({ items: [{ id: 3 }, { id: 1 }] });
            expect(track()).toContain('height: 100px');
        } finally {
            wrapper.unmount();
        }
    });

    it('reconciles an in-place same-length reorder in arbitrary mode', async () => {
        const mutableItems = reactive(items.slice(0, 20));
        const wrapper = mount(Or3Scroll, {
            props: {
                items: mutableItems,
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 1000,
                maintainBottom: false,
                mutationMode: 'arbitrary',
            },
            attachTo: document.body,
        });
        await nextTick();
        const measuredIndexFifteen = observeMock.mock.calls.find(
            ([element]) => (element as HTMLElement).dataset.index === '15'
        );
        measuredIndexFifteen?.[1]({
            borderBoxSize: [{ blockSize: 90 }],
        } as unknown as ResizeObserverEntry);
        await nextTick();

        mutableItems.reverse();
        await nextTick();
        (wrapper.vm as unknown as {
            scrollToItemKey: (key: number) => void;
        }).scrollToItemKey(10);
        await nextTick();

        expect((wrapper.find('.or3-scroll').element as HTMLElement).scrollTop).toBe(490);
        wrapper.unmount();
    });

    it('does not jump to the top when the first visible row is promoted', async () => {
        const initial = items.slice(0, 30);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: initial,
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 1000,
                maintainBottom: false,
                mutationMode: 'arbitrary',
            },
            attachTo: document.body,
        });
        await nextTick();

        const element = wrapper.find('.or3-scroll').element as HTMLElement;
        element.scrollTop = 500;
        element.getBoundingClientRect = () =>
            ({
                top: 0,
                bottom: 200,
                height: 200,
            }) as DOMRect;
        for (const item of wrapper.findAll('.or3-scroll-item')) {
            const row = item.element as HTMLElement;
            const index = Number(row.dataset.index);
            row.getBoundingClientRect = () => {
                const top = index * 50 - element.scrollTop;
                return {
                    top,
                    bottom: top + 50,
                    height: 50,
                } as DOMRect;
            };
        }
        element.dispatchEvent(new Event('scroll'));
        await nextTick();

        const promoted = initial[10];
        await wrapper.setProps({
            items: [promoted, ...initial.filter((item) => item !== promoted)],
        });
        await nextTick();

        expect(element.scrollTop).toBe(500);
        wrapper.unmount();
    });

    it('subtracts top padding from rendered and prefetched content offsets', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items: items.slice(0, 20),
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 0,
                prefetchOverscan: 1,
                paddingTop: 100,
                maintainBottom: false,
            },
            attachTo: document.body,
        });
        const element = wrapper.find('.or3-scroll').element as HTMLElement;
        element.scrollTop = 100;
        element.dispatchEvent(new Event('scroll'));
        await nextTick();

        expect(wrapper.find('.or3-scroll-item').attributes('data-index')).toBe('0');
        const prefetchEvents = wrapper.emitted('prefetchRange');
        expect(prefetchEvents?.[prefetchEvents.length - 1]?.[0]).toMatchObject({
            startIndex: 0,
        });
        wrapper.unmount();
    });

    it('re-registers same-key row measurements after a content reset', async () => {
        const reusedItems = items.slice(0, 3);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: reusedItems,
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 1000,
                maintainBottom: false,
                contentKey: 'thread-a',
            },
            attachTo: document.body,
        });
        await nextTick();
        const initialObserveCount = observeMock.mock.calls.length;

        await wrapper.setProps({ contentKey: 'thread-b' });
        await nextTick();

        expect(unobserveMock).toHaveBeenCalled();
        expect(observeMock.mock.calls.length).toBeGreaterThan(initialObserveCount);
        wrapper.unmount();
    });

    it('invalidates pending jump correction when contentKey changes', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items: items.slice(0, 20),
                itemKey: 'id' as never,
                estimateHeight: 50,
                maintainBottom: false,
                contentKey: 'thread-a',
            },
            attachTo: document.body,
        });
        await nextTick();
        (wrapper.vm as unknown as {
            scrollToIndex: (index: number) => void;
        }).scrollToIndex(10);

        await wrapper.setProps({
            contentKey: 'thread-b',
            items: items.slice(40, 60),
        });
        await nextTick();
        await nextTick();

        expect((wrapper.find('.or3-scroll').element as HTMLElement).scrollTop).toBe(0);
        wrapper.unmount();
    });

    it.each(['append-prepend', 'arbitrary'] as const)(
        'rebuilds once per content switch in %s mode',
        async (mutationMode) => {
            const replace = vi.spyOn(VirtualizerEngine.prototype, 'replaceHeights');
            const wrapper = mount(Or3Scroll, {
                props: {
                    items: items.slice(0, 20),
                    itemKey: 'id' as never,
                    mutationMode,
                    maintainBottom: false,
                    contentKey: 'a',
                    prefetchOverscan: 100,
                },
                slots: { default: '<template #default="{ item }">{{ item.text }}</template>' },
            });
            try {
                await nextTick();
                expect(replace).toHaveBeenCalledTimes(1);
                const before = wrapper.emitted('prefetchRange')?.length ?? 0;
                // The old first key now occurs far below the new first row.
                await wrapper.setProps({
                    items: [...items.slice(20, 40), items[0], items[40]],
                    contentKey: undefined,
                });
                expect(replace).toHaveBeenCalledTimes(2);
                expect(wrapper.emitted('prefetchRange')).toHaveLength(before + 1);
                expect(wrapper.get('.or3-scroll').element.scrollTop).toBe(0);
                expect(wrapper.get('.or3-scroll-item').text()).toBe('20');

                await wrapper.setProps({ items: items.slice(41, 61), contentKey: 'b' });
                expect(replace).toHaveBeenCalledTimes(3);
                expect(wrapper.get('.or3-scroll-item').text()).toBe('41');
                await wrapper.setProps({ items: items.slice(61, 81) });
                expect(replace).toHaveBeenCalledTimes(4);
                expect(wrapper.get('.or3-scroll-item').text()).toBe('61');
                await wrapper.setProps({ contentKey: 'c' });
                expect(replace).toHaveBeenCalledTimes(5);
            } finally {
                wrapper.unmount();
                replace.mockRestore();
            }
        }
    );

    it('establishes the initial bottom after contentKey and items change together', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items: items.slice(0, 20),
                itemKey: 'id' as never,
                estimateHeight: 50,
                maintainBottom: true,
                contentKey: 'thread-a',
            },
            attachTo: document.body,
        });
        await nextTick();
        (wrapper.vm as unknown as {
            scrollToIndex: (index: number) => void;
        }).scrollToIndex(10);

        await wrapper.setProps({
            contentKey: 'thread-b',
            items: items.slice(40, 60),
        });
        await nextTick();
        await nextTick();
        await nextTick();

        expect((wrapper.find('.or3-scroll').element as HTMLElement).scrollTop).toBe(800);
        wrapper.unmount();
    });

    it.each([false, true])('isolates track growth while following the tail (debug=%s)', async (debug) => {
        vi.stubEnv('MODE', 'development');
        vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
        const rows = items.slice();
        const renderRow = vi.fn(({ item }) => item.text);
        const renderDebug = vi.fn(() => null);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: rows,
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 0,
                tailCount: 0,
                prefetchOverscan: 100,
                maintainBottom: true,
                rowContentRevision: 0,
            },
            slots: { default: renderRow, ...(debug && { __debug: renderDebug }) },
            attachTo: document.body,
        });
        try {
            await flushPromises();
            vi.runAllTimers();
            await flushPromises();
            const tail = wrapper.get('[data-index="99"]').element;
            const resize = observeMock.mock.calls.find(([el]) => el === tail)![1];
            const track = wrapper.get('.or3-scroll-track').element as HTMLElement;
            const counts = () => ['scroll', 'reachBottom', 'prefetchRange'].map(
                event => wrapper.emitted(event)?.length ?? 0
            );
            const initial = counts();
            renderRow.mockClear();
            resize({ borderBoxSize: [{ blockSize: 51 }] });
            await flushPromises();
            expect(track.style.height).toBe('5001px');
            expect(wrapper.element.scrollTop).toBe(4801);
            expect(counts()).toEqual(initial);
            if (debug) {
                expect(renderDebug).toHaveBeenLastCalledWith(expect.objectContaining({
                    totalHeight: 5001, scrollTop: 4801,
                }));
            } else {
                expect(renderRow).not.toHaveBeenCalled();
            }

            rows[99] = { id: 99, text: 'updated' };
            await wrapper.setProps({ rowContentRevision: 1 });
            expect(tail.textContent).toBe('updated');
            expect(track.style.height).toBe('5001px');
            expect(wrapper.find('[data-index="96"]').exists()).toBe(true);
            resize({ borderBoxSize: [{ blockSize: 110 }] });
            await flushPromises();
            vi.runAllTimers();
            await flushPromises();
            expect(wrapper.find('[data-index="96"]').exists()).toBe(false);
            expect(counts()[2]).toBe(initial[2] + 1);
            await wrapper.setProps({ paddingTop: 10, paddingBottom: 20 });
            await flushPromises();
            expect(track.style.height).toBe('5090px');
            expect(wrapper.element.scrollTop).toBe(4890);
        } finally {
            wrapper.unmount();
            vi.useRealTimers();
            vi.unstubAllEnvs();
        }
    });

    it('emits a scroll event when bottom-pinned growth first makes the list scrollable', async () => {
        // Match the browser order: observer microtasks run before animation frames.
        vi.stubEnv('MODE', 'development');
        vi.useFakeTimers({ toFake: ['requestAnimationFrame', 'cancelAnimationFrame'] });
        const wrapper = mount(Or3Scroll, {
            props: {
                items: items.slice(0, 1),
                itemKey: 'id' as never,
                estimateHeight: 50,
                maintainBottom: true,
            },
            attachTo: document.body,
        });

        try {
            await flushPromises();
            vi.runAllTimers();
            const initialScrollEvents = wrapper.emitted('scroll') ?? [];
            const scrollCount = initialScrollEvents.length;
            expect(initialScrollEvents[scrollCount - 1]?.[0]).toMatchObject({
                scrollHeight: 200,
                clientHeight: 200,
            });
            const row = wrapper.get('.or3-scroll-item').element;
            const observation = observeMock.mock.calls.find(([observed]) => observed === row);
            expect(observation).toBeDefined();

            observation?.[1]({ borderBoxSize: [{ blockSize: 250 }] });
            await flushPromises();
            vi.runAllTimers();

            expect(wrapper.emitted('scroll')).toHaveLength(scrollCount + 1);
            expect(wrapper.emitted('scroll')?.[scrollCount]?.[0]).toMatchObject({
                scrollTop: 50,
                scrollHeight: 250,
                clientHeight: 200,
                isAtBottom: true,
            });

            observation?.[1]({ borderBoxSize: [{ blockSize: 300 }] });
            await flushPromises();
            const element = wrapper.get('.or3-scroll').element;
            expect(element.scrollTop).toBe(100);
            element.dispatchEvent(new Event('scroll'));

            expect(vi.getTimerCount()).toBe(0);
            expect(wrapper.emitted('scroll')).toHaveLength(scrollCount + 1);
        } finally {
            wrapper.unmount();
            vi.useRealTimers();
            vi.unstubAllEnvs();
        }
    });

    it('does not let an early native scrollend redirect a jump to bottom', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items,
                itemKey: 'id' as never,
                estimateHeight: 50,
                maintainBottom: true,
            },
            attachTo: document.body,
        });
        await nextTick();
        const element = wrapper.find('.or3-scroll').element as HTMLElement;

        (wrapper.vm as unknown as {
            scrollToIndex: (index: number) => void;
        }).scrollToIndex(10);
        element.dispatchEvent(new Event('scrollend'));
        await nextTick();

        expect(element.scrollTop).toBe(500);
        wrapper.unmount();
    });

    it('does not compensate an unchanged layout when user scrolling ends', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items: items.slice(0, 20),
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 1000,
                maintainBottom: false,
            },
            attachTo: document.body,
        });
        await nextTick();

        const element = wrapper.find('.or3-scroll').element as HTMLElement;
        element.scrollTop = 300;
        element.getBoundingClientRect = () =>
            ({
                top: 0,
                bottom: 200,
                height: 200,
            }) as DOMRect;
        for (const item of wrapper.findAll('.or3-scroll-item')) {
            const row = item.element as HTMLElement;
            const index = Number(row.dataset.index);
            row.getBoundingClientRect = () => {
                const top = index * 50 - element.scrollTop + 8;
                return {
                    top,
                    bottom: top + 50,
                    height: 50,
                } as DOMRect;
            };
        }

        element.dispatchEvent(new WheelEvent('wheel', { deltaY: 300 }));
        element.dispatchEvent(new Event('scroll'));
        await nextTick();
        element.dispatchEvent(new Event('scrollend'));
        await nextTick();
        const compensatedTop = element.scrollTop;
        expect(compensatedTop).toBe(300);

        element.dispatchEvent(new Event('scrollend'));
        await nextTick();
        expect(element.scrollTop).toBe(compensatedTop);
        wrapper.unmount();
    });

    it('gives an active user gesture priority over same-frame arbitrary content', async () => {
        const initial = items.slice(0, 20);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: initial,
                itemKey: 'id' as never,
                estimateHeight: 50,
                maintainBottom: true,
                mutationMode: 'arbitrary',
            },
            attachTo: document.body,
        });
        await nextTick();
        const element = wrapper.find('.or3-scroll').element as HTMLElement;
        element.scrollTop = 800;
        element.dispatchEvent(new Event('scroll'));
        await nextTick();

        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
        element.scrollTop = 100;
        element.dispatchEvent(new Event('scroll'));
        element.dispatchEvent(new Event('scrollend'));
        await wrapper.setProps({ items: [...initial, items[20]] });
        await nextTick();

        expect(element.scrollTop).toBe(100);
        wrapper.unmount();
    });

    it.each([9, 7, 2, 0])('forgets removed measurements when keeping %i of 10 rows', async (count) => {
        const initial = items.slice(0, 10);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: initial, itemKey: 'id' as never, estimateHeight: 50,
                overscan: 700, maintainBottom: false, prefetchOverscan: 700,
            },
            attachTo: document.body,
        });
        const track = () => wrapper.get('.or3-scroll-track').attributes('style');
        const observe = (index: number) => {
            const row = wrapper.get(`[data-index="${index}"]`).element;
            const callback = observeMock.mock.calls.find(([el]) => el === row)?.[1];
            return { row, measure: (blockSize: number) => callback({ borderBoxSize: [{ blockSize }] }) };
        };
        try {
            await flushPromises();
            const first = observe(0);
            const last = observe(9);
            first.measure(65);
            last.measure(90);
            await flushPromises();
            expect(track()).toContain('height: 555px');

            // Hold both observer and frame flushes across removal and key reuse.
            const queued: VoidFunction[] = [];
            const microtask = vi.spyOn(globalThis, 'queueMicrotask').mockImplementation(
                (callback) => { queued.push(callback); }
            );
            try {
                first.measure(70);
                last.measure(110);
                await wrapper.setProps({ items: initial.slice(0, count) });
                expect(unobserveMock).toHaveBeenCalledWith(last.row);
                if (count) {
                    expect(track()).toContain(`height: ${count * 50 + 15}px`);
                    const events = wrapper.emitted('prefetchRange')!;
                    expect(events[events.length - 1][0]).toEqual({ startIndex: 0, endIndex: count - 1 });
                }
                await wrapper.setProps({ items: initial });
            } finally {
                microtask.mockRestore();
            }
            queued.forEach((callback) => callback());
            await flushPromises();
            expect(track()).toContain(`height: ${count ? 520 : 500}px`);
            const replacement = observe(9);
            expect(replacement.row).not.toBe(last.row);
            replacement.measure(90);
            await flushPromises();
            expect(track()).toContain(`height: ${count ? 560 : 540}px`);
        } finally {
            wrapper.unmount();
        }
    });

    it('keeps following or browsing through tail deletion and re-append', async () => {
        const wrapper = mount(Or3Scroll, {
            props: { items, itemKey: 'id' as never, estimateHeight: 50, maintainBottom: true },
            attachTo: document.body,
        });
        const element = wrapper.get('.or3-scroll').element as HTMLElement;
        const short = items.slice(0, -1);
        try {
            await flushPromises();
            expect(element.scrollTop).toBe(4800);
            await wrapper.setProps({ items: short });
            await wrapper.setProps({ items });
            await flushPromises();
            expect(element.scrollTop).toBe(4800);

            element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
            element.scrollTop = 2115;
            element.dispatchEvent(new Event('scroll'));
            await flushPromises();
            element.dispatchEvent(new Event('scrollend'));
            await wrapper.setProps({ items: short });
            expect(element.scrollTop).toBe(2115);
            await wrapper.setProps({ items });
            await flushPromises();
            expect(element.scrollTop).toBe(2115);
        } finally {
            wrapper.unmount();
        }
    });

    it('keeps the committed track height stable while an active gesture truncates rows', async () => {
        const initial = items.slice(0, 20);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: initial,
                itemKey: 'id' as never,
                estimateHeight: 50,
                maintainBottom: false,
            },
            attachTo: document.body,
        });
        await nextTick();
        const element = wrapper.find('.or3-scroll').element as HTMLElement;
        const track = wrapper.find('.or3-scroll-track');
        element.scrollTop = 300;
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -50 }));

        await wrapper.setProps({ items: initial.slice(0, 10) });
        await nextTick();
        expect(track.attributes('style')).toContain('height: 1000px');

        element.dispatchEvent(new Event('scrollend'));
        await nextTick();
        expect(track.attributes('style')).toContain('height: 500px');
        wrapper.unmount();
    });

    it('does not commit measurement growth between gesture start and movement', async () => {
        const initial = items.slice(0, 20);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: initial,
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 1000,
                maintainBottom: true,
            },
            attachTo: document.body,
        });
        await nextTick();
        const element = wrapper.find('.or3-scroll').element as HTMLElement;
        const track = wrapper.find('.or3-scroll-track');
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -50 }));
        const firstObserver = observeMock.mock.calls.find(
            ([observed]) => (observed as HTMLElement).dataset.index === '0'
        );
        firstObserver?.[1]({
            borderBoxSize: [{ blockSize: 75 }],
        } as unknown as ResizeObserverEntry);
        await nextTick();

        expect(track.attributes('style')).toContain('height: 1000px');
        element.dispatchEvent(new Event('scrollend'));
        await nextTick();
        expect(track.attributes('style')).toContain('height: 1025px');
        wrapper.unmount();
    });

    it('refreshes exposed bottom state after structural changes', async () => {
        const initial = items.slice(0, 4);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: initial,
                itemKey: 'id' as never,
                estimateHeight: 50,
                maintainBottom: false,
            },
            attachTo: document.body,
        });
        await nextTick();

        await wrapper.setProps({ items: [...initial, items[4]] });
        await nextTick();

        expect((wrapper.vm as unknown as { isAtBottom: boolean }).isAtBottom).toBe(false);
        wrapper.unmount();
    });

    it('preserves the visible anchor when measuring with top padding', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items: items.slice(0, 20),
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 1000,
                paddingTop: 28,
                maintainBottom: false,
            },
            attachTo: document.body,
        });
        await nextTick();

        const element = wrapper.find('.or3-scroll').element as HTMLElement;
        element.scrollTop = 300;
        element.getBoundingClientRect = () =>
            ({
                top: 0,
                bottom: 200,
                height: 200,
            }) as DOMRect;
        for (const item of wrapper.findAll('.or3-scroll-item')) {
            const row = item.element as HTMLElement;
            const index = Number(row.dataset.index);
            row.getBoundingClientRect = () => {
                const top = 28 + index * 50 - element.scrollTop;
                return {
                    top,
                    bottom: top + 50,
                    height: 50,
                } as DOMRect;
            };
        }
        element.dispatchEvent(new Event('scroll'));
        await nextTick();

        const firstRowObserver = observeMock.mock.calls.find(
            ([observed]) => (observed as HTMLElement).dataset.index === '0'
        );
        expect(firstRowObserver).toBeTruthy();
        firstRowObserver?.[1]({
            borderBoxSize: [{ blockSize: 75 }],
        } as unknown as ResizeObserverEntry);
        await nextTick();

        // The row above the viewport grew by 25px, so preserving the same
        // within-row anchor moves scrollTop from 300px to 325px. Top padding
        // is part of both coordinate conversions and must not create drift.
        expect(element.scrollTop).toBe(325);
        wrapper.unmount();
    });

    it('anchors resize compensation to the pre-layout virtualizer model', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items: items.slice(0, 20),
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 1000,
                maintainBottom: false,
            },
            attachTo: document.body,
        });
        await nextTick();

        const element = wrapper.find('.or3-scroll').element as HTMLElement;
        element.scrollTop = 300;
        let browserLayoutShift = 0;
        element.getBoundingClientRect = () =>
            ({ top: 0, bottom: 200, height: 200 }) as DOMRect;
        for (const item of wrapper.findAll('.or3-scroll-item')) {
            const row = item.element as HTMLElement;
            const index = Number(row.dataset.index);
            row.getBoundingClientRect = () => {
                const top = index * 50 - element.scrollTop + browserLayoutShift;
                return { top, bottom: top + 50, height: 50 } as DOMRect;
            };
        }
        element.dispatchEvent(new Event('scroll'));
        await nextTick();

        const firstRowObserver = observeMock.mock.calls.find(
            ([observed]) => (observed as HTMLElement).dataset.index === '0'
        );
        browserLayoutShift = 25;
        firstRowObserver?.[1]({
            borderBoxSize: [{ blockSize: 75 }],
        } as unknown as ResizeObserverEntry);
        await nextTick();

        expect(element.scrollTop).toBe(325);
        wrapper.unmount();
    });

    it('clears old interaction state when contentKey resets the list', async () => {
        const first = items.slice(0, 10);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: first,
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 1000,
                maintainBottom: false,
                contentKey: 'thread-a',
            },
            attachTo: document.body,
        });
        await nextTick();
        const element = wrapper.find('.or3-scroll').element as HTMLElement;
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: 20 }));

        await wrapper.setProps({
            contentKey: 'thread-b',
            items: items.slice(20, 30),
        });
        await nextTick();
        const resetObserveCount = observeMock.mock.calls.length;
        const resetRowObserver = observeMock.mock.calls
            .slice(0, resetObserveCount)
            .reverse()
            .find(([observed]) => (observed as HTMLElement).dataset.index === '0');
        resetRowObserver?.[1]({
            borderBoxSize: [{ blockSize: 75 }],
        } as unknown as ResizeObserverEntry);
        await nextTick();

        expect(wrapper.find('.or3-scroll-track').attributes('style')).toContain(
            'height: 525px'
        );
        wrapper.unmount();
    });

    it('releases row ref callbacks when virtual rows unmount', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items,
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 0,
                maintainBottom: false,
            },
            attachTo: document.body,
        });
        await nextTick();
        const element = wrapper.find('.or3-scroll').element as HTMLElement;
        const firstCallback = observeMock.mock.calls.find(
            ([observed]) => (observed as HTMLElement).dataset.index === '0'
        )?.[1];

        element.scrollTop = 1000;
        element.dispatchEvent(new Event('scroll'));
        await nextTick();
        await nextTick();
        element.scrollTop = 0;
        element.dispatchEvent(new Event('scroll'));
        await nextTick();
        await nextTick();

        const callbacksForFirstRow = observeMock.mock.calls
            .filter(([observed]) => (observed as HTMLElement).dataset.index === '0')
            .map(([, callback]) => callback);
        expect(callbacksForFirstRow[callbacksForFirstRow.length - 1]).not.toBe(
            firstCallback
        );
        wrapper.unmount();
    });

    it('indexes large mounts and replacements without retaining removed keys', async () => {
        const count = 160_000;
        const wrapper = mount(Or3Scroll, {
            props: {
                items: markRaw(Array.from({ length: count }, (_, id) => id)),
                itemKey: (item: unknown) => item as number,
                estimateHeight: 50,
                maintainBottom: false,
            },
        });
        await flushPromises();
        const element = wrapper.get('.or3-scroll').element as HTMLElement;
        const api = wrapper.vm as unknown as { scrollToItemKey: (key: number) => void };
        api.scrollToItemKey(count - 1);
        expect(element.scrollTop).toBe(count * 50 - 200);

        await wrapper.setProps({
            items: markRaw(Array.from({ length: count }, (_, id) => count + id)),
        });
        await flushPromises();
        api.scrollToItemKey(count + 10);
        expect(element.scrollTop).toBe(500);
        api.scrollToItemKey(0);
        expect(element.scrollTop).toBe(500);
        wrapper.unmount();
    });

    it('keeps the reader anchored across a history page larger than the argument limit', async () => {
        const count = 160_000;
        const tail = Array.from({ length: 40 }, (_, id) => count + id);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: tail,
                itemKey: (item: unknown) => item as number,
                estimateHeight: 50,
                maintainBottom: false,
            },
        });
        await flushPromises();
        const element = wrapper.get('.or3-scroll').element as HTMLElement;
        const api = wrapper.vm as unknown as { scrollToItemKey: (key: number) => void };
        api.scrollToItemKey(count + 15);
        await flushPromises();
        expect(element.scrollTop).toBe(750);

        await wrapper.setProps({
            items: markRaw(Array.from({ length: count + tail.length }, (_, id) => id)),
        });
        await flushPromises();
        expect(element.scrollTop).toBe(count * 50 + 750);
        api.scrollToItemKey(0);
        expect(element.scrollTop).toBe(0);
        api.scrollToItemKey(count + 10);
        expect(element.scrollTop).toBe((count + 10) * 50);
        wrapper.unmount();
    });

    it('does not mount a full hidden copy of a prepended history page', async () => {
        const initial = items.slice(50, 70);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: initial,
                itemKey: 'id' as never,
                estimateHeight: 50,
                overscan: 0,
                loadingHistory: true,
                maintainBottom: false,
            },
            attachTo: document.body,
        });
        await nextTick();
        const prepend = Array.from({ length: 1000 }, (_, id) => ({
            id: 1000 + id,
            text: `history-${id}`,
        }));

        await wrapper.setProps({ items: [...prepend, ...initial] });
        await nextTick();

        expect(wrapper.find('.or3-scroll-hidden-pool').exists()).toBe(false);
        expect(wrapper.findAll('.or3-scroll-item').length).toBeLessThan(20);
        wrapper.unmount();
    });

    it('renders the prepend loader outside the translated slice', async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items: items.slice(0, 20),
                itemKey: 'id' as never,
                loadingHistory: true,
                maintainBottom: false,
            },
            slots: {
                'prepend-loading': '<div data-test="loader">Loading</div>',
            },
            attachTo: document.body,
        });
        await nextTick();

        const loader = wrapper.find('.or3-scroll-prepend-loading');
        expect(loader.exists()).toBe(true);
        expect(loader.element.parentElement).toBe(
            wrapper.find('.or3-scroll-track').element
        );
        expect(wrapper.find('.or3-scroll-slice [data-test="loader"]').exists()).toBe(
            false
        );
        wrapper.unmount();
    });

    it('finishes same-frame scroll work before native scrollend commits', async () => {
        const initial = items.slice(0, 20);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: initial,
                itemKey: 'id' as never,
                estimateHeight: 50,
                maintainBottom: false,
            },
            attachTo: document.body,
        });
        await nextTick();
        const element = wrapper.find('.or3-scroll').element as HTMLElement;
        element.scrollTop = 300;
        element.dispatchEvent(new Event('scroll'));
        element.dispatchEvent(new Event('scrollend'));

        await wrapper.setProps({ items: initial.slice(0, 10) });
        await nextTick();

        expect(wrapper.find('.or3-scroll-track').attributes('style')).toContain(
            'height: 500px'
        );
        wrapper.unmount();
    });

    it.each([75, 35])('preserves a touch fling across measured rows of height %i', async (height) => {
        const wrapper = mount(Or3Scroll, {
            props: { items, itemKey: 'id' as never, estimateHeight: 50, overscan: 300, maintainBottom: false },
            attachTo: document.body,
        });
        try {
            await flushPromises();
            const element = wrapper.get('.or3-scroll').element as HTMLElement;
            const move = async (top: number) => {
                element.scrollTop = top;
                element.dispatchEvent(new Event('scroll'));
                await flushPromises();
            };
            const resize = async (index: number) => {
                const row = wrapper.get(`[data-index="${index}"]`).element;
                const observation = observeMock.mock.calls.find(([node]) => node === row);
                expect(observation).toBeDefined();
                observation![1]({ borderBoxSize: [{ blockSize: height }] });
                await flushPromises();
            };
            element.dispatchEvent(new Event('touchstart'));
            await move(750);
            await resize(13);
            expect(element.scrollTop).toBe(750);
            element.dispatchEvent(new Event('touchend'));
            await move(650);
            await resize(11);
            expect(element.scrollTop).toBe(650);
            await move(635);
            element.dispatchEvent(new Event('scrollend'));
            await flushPromises();
            expect(element.scrollTop).toBe(635 + 2 * (height - 50));
            element.dispatchEvent(new Event('scrollend'));
            expect(element.scrollTop).toBe(635 + 2 * (height - 50));
        } finally {
            wrapper.unmount();
        }
    });

    it.each([
        { top: 0, growth: 120, handoff: true },
        { top: -15, growth: 120 },
        { top: 0.25, growth: 400 },
    ])('releases $growth px of growth at the touch boundary ($top px)', async ({ top, growth, handoff }) => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items, itemKey: 'id' as never, estimateHeight: 50,
                paddingTop: 28, overscan: 600, maintainBottom: false,
            },
            attachTo: document.body,
        });
        try {
            await flushPromises();
            const element = wrapper.get('.or3-scroll').element as HTMLElement;
            const move = async (position: number) => {
                element.scrollTop = position;
                element.dispatchEvent(new Event('scroll'));
                await flushPromises();
            };
            const transform = () => wrapper.get('.or3-scroll-slice').attributes('style');
            element.dispatchEvent(new Event('touchstart'));
            await move(200);
            const row = wrapper.get('[data-index="1"]').element;
            const observation = observeMock.mock.calls.find(([node]) => node === row);
            observation![1]({ borderBoxSize: [{ blockSize: 50 + growth }] });
            await flushPromises();
            expect(element.scrollTop).toBe(200);
            expect(transform()).toContain(`translateY(${28 - growth}px)`);
            element.dispatchEvent(new Event('touchend'));
            // Once growth exceeds the remaining scroll distance, each 20px
            // momentum step must still move the content by exactly 20px.
            for (let y = 180; y >= 60; y -= 20) {
                await move(y);
                expect(element.scrollTop).toBe(y);
                expect(transform()).toContain(`translateY(${28 - growth}px)`);
            }
            // Also cover a direct jump or rubber-band before the handoff.
            if (handoff) {
                await move(40);
                expect(element.scrollTop).toBe(40 + growth);
                expect(transform()).toContain('translateY(28px)');
            }
            await move(top);
            expect(transform()).toContain('translateY(28px)');
            expect(element.scrollTop).toBe(top);
            element.dispatchEvent(new Event('scrollend'));
            await flushPromises();
            expect(element.scrollTop).toBe(top);
            expect(transform()).toContain('translateY(28px)');
        } finally {
            wrapper.unmount();
        }
    });

    it('does not finish touch scrolling until the touch is released', async () => {
        vi.useFakeTimers();
        try {
            const initial = items.slice(0, 20);
            const wrapper = mount(Or3Scroll, {
                props: {
                    items: initial,
                    itemKey: 'id' as never,
                    estimateHeight: 50,
                    overscan: 1000,
                    maintainBottom: false,
                },
                attachTo: document.body,
            });
            await nextTick();
            const element = wrapper.find('.or3-scroll').element as HTMLElement;
            element.dispatchEvent(new TouchEvent('touchstart'));
            await vi.advanceTimersByTimeAsync(200);

            const firstRowObserver = observeMock.mock.calls.find(
                ([observed]) => (observed as HTMLElement).dataset.index === '0'
            );
            firstRowObserver?.[1]({
                borderBoxSize: [{ blockSize: 75 }],
            } as unknown as ResizeObserverEntry);
            await nextTick();
            expect(wrapper.find('.or3-scroll-track').attributes('style')).toContain(
                'height: 1000px'
            );

            element.dispatchEvent(new TouchEvent('touchend'));
            await vi.advanceTimersByTimeAsync(140);
            await nextTick();
            expect(wrapper.find('.or3-scroll-track').attributes('style')).toContain(
                'height: 1025px'
            );
            wrapper.unmount();
        } finally {
            vi.useRealTimers();
        }
    });

    const mountTouchList = async () => {
        const wrapper = mount(Or3Scroll, {
            props: {
                items: items.slice(0, 20), itemKey: 'id' as never,
                estimateHeight: 50, overscan: 1000, maintainBottom: false,
            },
            slots: { default: '<span class="content"></span>' },
            attachTo: document.body,
        });
        await flushPromises();
        const measure = async (index: number, height: number) => {
            const row = wrapper.get(`[data-index="${index}"]`).element;
            const observation = observeMock.mock.calls.find(([node]) => node === row);
            observation![1]({ borderBoxSize: [{ blockSize: height }] });
            await flushPromises();
        };
        return {
            wrapper, measure,
            element: wrapper.get('.or3-scroll').element as HTMLElement,
            track: () => wrapper.get('.or3-scroll-track').attributes('style'),
        };
    };

    it('ends a touch whose starting element was replaced mid-gesture', async () => {
        vi.useFakeTimers();
        const { wrapper, measure, element, track } = await mountTouchList();
        try {
            // An image finishing its load swaps the node under the finger. Its
            // touchend then goes to the detached node and never bubbles here.
            const touched = element.querySelector('.content')!;
            touched.dispatchEvent(new Event('touchstart', { bubbles: true }));
            touched.remove();
            await measure(0, 75);
            expect(track()).toContain('height: 1000px');
            touched.dispatchEvent(new Event('touchend', { bubbles: true }));
            await vi.advanceTimersByTimeAsync(140);
            expect(track()).toContain('height: 1025px');
        } finally {
            wrapper.unmount();
            vi.useRealTimers();
        }
    });

    it('keeps the gesture active until the last finger on the list lifts', async () => {
        vi.useFakeTimers();
        const { wrapper, measure, element, track } = await mountTouchList();
        try {
            const [first, second] = element.querySelectorAll('.content');
            const lift = (target: Element, held: Element[]) => target.dispatchEvent(
                Object.assign(new Event('touchend', { bubbles: true }), {
                    touches: held.map((node) => ({ target: node })),
                })
            );
            first.dispatchEvent(new Event('touchstart', { bubbles: true }));
            second.dispatchEvent(new Event('touchstart', { bubbles: true }));
            await measure(0, 75);
            lift(first, [second]);
            await vi.advanceTimersByTimeAsync(300);
            expect(track()).toContain('height: 1000px');
            // A finger resting elsewhere on the page does not hold the list.
            lift(second, [document.body]);
            await vi.advanceTimersByTimeAsync(140);
            expect(track()).toContain('height: 1025px');
        } finally {
            wrapper.unmount();
            vi.useRealTimers();
        }
    });

    it('does not settle a fling whose scroll events are held back by a long task', async () => {
        vi.useFakeTimers();
        const { wrapper, measure, element } = await mountTouchList();
        try {
            const move = async (top: number) => {
                element.scrollTop = top;
                element.dispatchEvent(new Event('scroll'));
                await flushPromises();
            };
            element.dispatchEvent(new Event('touchstart'));
            element.dispatchEvent(new Event('touchend'));
            await move(600);
            await measure(0, 75);
            // The browser keeps moving, but no event has been delivered yet.
            element.scrollTop = 500;
            const settling = vi.advanceTimersByTimeAsync(140);
            element.scrollTop = 480;
            await settling;
            // Settling here would have written 25px of correction mid-fling.
            expect(element.scrollTop).toBe(480);
            await move(470);
            await vi.advanceTimersByTimeAsync(140);
            expect(element.scrollTop).toBe(495);
        } finally {
            wrapper.unmount();
            vi.useRealTimers();
        }
    });

    it('keeps measured rows when the list is hidden, but accepts a real empty row', async () => {
        const { wrapper, measure, element, track } = await mountTouchList();
        const boxes = vi.spyOn(element, 'getClientRects');
        try {
            await measure(0, 75);
            expect(track()).toContain('height: 1025px');
            // display:none and KeepAlive detachment report every row as 0px.
            boxes.mockReturnValue([] as unknown as DOMRectList);
            await measure(0, 0);
            await measure(1, 0);
            expect(track()).toContain('height: 1025px');
            boxes.mockReturnValue([{}] as unknown as DOMRectList);
            await measure(1, 0);
            expect(track()).toContain('height: 975px');
        } finally {
            wrapper.unmount();
        }
    });

    it('sizes unmeasured rows from estimateItemHeight through append, prepend and reset', async () => {
        const estimateItemHeight = (item: { id: number }) =>
            item.id === 3 ? NaN : item.id < 0 ? 300 : 100 + item.id;
        const initial = items.slice(0, 5);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: initial, itemKey: 'id' as never, estimateHeight: 50,
                estimateItemHeight: estimateItemHeight as never,
                maintainBottom: false, contentKey: 'a',
            },
            attachTo: document.body,
        });
        const track = () => wrapper.get('.or3-scroll-track').attributes('style');
        try {
            await flushPromises();
            // 100 + 101 + 102 + the 50px fallback + 104
            expect(track()).toContain('height: 457px');
            const appended = [...initial, items[5]];
            await wrapper.setProps({ items: appended });
            await flushPromises();
            expect(track()).toContain('height: 562px');
            await wrapper.setProps({ items: [{ id: -1, text: 'older' }, ...appended] });
            await flushPromises();
            expect(track()).toContain('height: 862px');
            await wrapper.setProps({ items: initial.slice(0, 2), contentKey: 'b' });
            await flushPromises();
            expect(track()).toContain('height: 201px');
        } finally {
            wrapper.unmount();
        }
    });

    it('treats maintainBottom=false as a suspension until physically at bottom', async () => {
        const initial = items.slice(0, 20);
        const wrapper = mount(Or3Scroll, {
            props: {
                items: initial,
                itemKey: 'id' as never,
                estimateHeight: 50,
                maintainBottom: true,
            },
            attachTo: document.body,
        });
        await nextTick();
        const element = wrapper.find('.or3-scroll').element as HTMLElement;

        await wrapper.setProps({ maintainBottom: false });
        element.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
        element.scrollTop = 300;
        element.dispatchEvent(new Event('scroll'));
        await nextTick();

        await wrapper.setProps({ items: [...initial, items[20]] });
        await wrapper.setProps({ maintainBottom: true });
        await wrapper.setProps({ items: [...initial, items[20], items[21]] });
        await nextTick();
        expect(element.scrollTop).toBe(300);

        element.dispatchEvent(new WheelEvent('wheel', { deltaY: 600 }));
        element.scrollTop = 900;
        element.dispatchEvent(new Event('scroll'));
        await nextTick();
        element.dispatchEvent(new Event('scrollend'));
        await nextTick();
        await wrapper.setProps({
            items: [...initial, items[20], items[21], items[22]],
        });
        await nextTick();
        await nextTick();
        expect(element.scrollTop).toBe(950);
        wrapper.unmount();
    });
});
