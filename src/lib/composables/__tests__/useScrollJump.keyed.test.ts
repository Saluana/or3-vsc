// @vitest-environment jsdom
import { mount } from '@vue/test-utils';
import { effectScope, nextTick, ref, shallowRef } from 'vue';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Or3Scroll from '../../components/Or3Scroll.vue';
import { useScrollJump, type Or3ScrollRef } from '../useScrollJump';

type Row = { id: string | number };

function setup() {
    const rows: Row[] = Array.from({ length: 100 }, (_, id) => ({ id }));
    const wrapper = mount(Or3Scroll, {
        props: { items: rows, itemKey: 'id' as never, maintainBottom: false },
    });
    const scrollerRef = shallowRef(wrapper.vm as unknown as Or3ScrollRef);
    const items = ref(rows.slice());
    const getItemId = vi.fn((row: Row) => row.id);
    const loadHistoryUntil = vi.fn(() => Promise.resolve());
    const scope = effectScope();
    const jump = scope.run(() =>
        useScrollJump({ scrollerRef, items, getItemId, loadHistoryUntil })
    )!;
    return {
        ...jump,
        items,
        scrollerRef,
        getItemId,
        loadHistoryUntil,
        stop() {
            scope.stop();
            wrapper.unmount();
        },
    };
}

describe('useScrollJump with Or3Scroll', () => {
    let fixture: ReturnType<typeof setup>;
    beforeEach(async () => {
        fixture = setup();
        await nextTick();
    });
    afterEach(() => fixture.stop());

    it('checks only the target row for varying loaded keys', async () => {
        const { jumpTo, getItemId, loadHistoryUntil } = fixture;
        for (const id of [98, 51, 99]) {
            getItemId.mockClear();
            await jumpTo(id);
            expect(getItemId.mock.calls.map(([row]) => row.id)).toEqual([
                id, id, id,
            ]);
        }
        expect(loadHistoryUntil).not.toHaveBeenCalled();
    });

    it('scans when the selector disagrees or the index is out of bounds', async () => {
        const { jumpTo, items, getItemId, loadHistoryUntil } = fixture;
        getItemId.mockImplementation(row => 99 - Number(row.id));
        await jumpTo(99);
        items.value = [{ id: 1 }];
        await jumpTo(98);
        expect(loadHistoryUntil).not.toHaveBeenCalled();
    });

    it('rejects a numeric hint for a string ID and observes in-place arrival', async () => {
        const { jumpTo, items, loadHistoryUntil, jumpState } = fixture;
        items.value[99] = { id: '99' };
        loadHistoryUntil.mockReturnValue(new Promise<void>(() => {}));
        const pending = jumpTo(99, { direction: 'down' });
        await nextTick();
        expect(loadHistoryUntil).toHaveBeenCalledWith(99, 'down');
        items.value[90].id = 99;
        await pending;
        expect(jumpState.value.state).toBe('idle');
    });

    it('ignores a late history rejection after a loaded jump takes over', async () => {
        const { jumpTo, scrollerRef, loadHistoryUntil, jumpState } = fixture;
        let reject!: (error: Error) => void;
        loadHistoryUntil.mockReturnValue(new Promise<void>((_, fail) => {
            reject = fail;
        }));
        const stale = jumpTo('old');
        await nextTick();
        const latest = jumpTo(97);
        const scrollToItemKey = vi.fn();
        scrollerRef.value = { scrollToItemKey };
        reject(new Error('stale'));
        await Promise.all([stale, latest]);
        expect(scrollToItemKey).toHaveBeenCalledWith(97, { align: 'center' });
        expect(jumpState.value.state).toBe('idle');
    });

    it('rechecks membership and dispatches only to the current scroller', async () => {
        const { jumpTo, items, scrollerRef, jumpState } = fixture;
        const original = scrollerRef.value;
        const scrollToItemKey = vi.fn();
        const deleted = jumpTo(99);
        items.value.pop();
        scrollerRef.value = { scrollToItemKey };
        await deleted;
        expect(scrollToItemKey).not.toHaveBeenCalled();
        expect(jumpState.value.state).toBe('idle');

        scrollerRef.value = original;
        const cancelled = jumpTo(97);
        const latest = jumpTo(98, { align: 'end' });
        scrollerRef.value = { scrollToItemKey };
        await Promise.all([cancelled, latest]);
        expect(scrollToItemKey).toHaveBeenCalledTimes(1);
        expect(scrollToItemKey).toHaveBeenCalledWith(98, { align: 'end' });
    });
});
