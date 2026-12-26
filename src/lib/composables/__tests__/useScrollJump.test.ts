import { nextTick, ref } from 'vue';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useScrollJump, type Or3ScrollRef } from '../useScrollJump';

type Item = { id: string | number };

const deferred = () => {
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
};

describe('useScrollJump', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('preserves numeric keys and requested alignment', async () => {
        const scrollToItemKey = vi.fn();
        const items = ref<Item[]>([{ id: 42 }]);
        const { jumpTo, jumpState } = useScrollJump({
            scrollerRef: ref<Or3ScrollRef>({ scrollToItemKey }),
            items,
            getItemId: (item) => item.id,
            loadHistoryUntil: vi.fn(),
        });

        await jumpTo(42, { align: 'end' });

        expect(scrollToItemKey).toHaveBeenCalledWith(42, { align: 'end' });
        expect(jumpState.value).toEqual({ state: 'idle' });
    });

    it('only dispatches the latest history load in a synchronous burst', async () => {
        const scrollToItemKey = vi.fn();
        const items = ref<Item[]>([]);
        const loadHistoryUntil = vi.fn(() => deferred().promise);
        const { jumpTo, jumpState } = useScrollJump({
            scrollerRef: ref({ scrollToItemKey }),
            items,
            getItemId: (item) => item.id,
            loadHistoryUntil,
        });

        const stale = Array.from({ length: 49 }, (_, id) => jumpTo(id));
        const active = jumpTo(49, { align: 'start', direction: 'down' });
        await Promise.all(stale);

        expect(loadHistoryUntil).toHaveBeenCalledTimes(1);
        expect(loadHistoryUntil).toHaveBeenCalledWith(49, 'down');
        expect(jumpState.value).toEqual({
            state: 'waitingForHistory',
            targetId: 49,
            align: 'start',
            direction: 'down',
        });
        expect(scrollToItemKey).not.toHaveBeenCalled();

        items.value = [{ id: 49 }];
        await active;
        expect(scrollToItemKey).toHaveBeenCalledTimes(1);
        expect(scrollToItemKey).toHaveBeenCalledWith(49, { align: 'start' });
        expect(jumpState.value).toEqual({ state: 'idle' });
    });

    it('skips pending history when a loaded key supersedes it', async () => {
        const scrollToItemKey = vi.fn();
        const loadHistoryUntil = vi.fn();
        const { jumpTo } = useScrollJump({
            scrollerRef: ref({ scrollToItemKey }),
            items: ref([{ id: 1 }]),
            getItemId: (item) => item.id,
            loadHistoryUntil,
        });

        await Promise.all([jumpTo(0), jumpTo(1)]);
        expect(loadHistoryUntil).not.toHaveBeenCalled();
        expect(scrollToItemKey).toHaveBeenCalledTimes(1);
        expect(scrollToItemKey).toHaveBeenCalledWith(1, { align: 'center' });
    });

    it('dispatches tick-separated loads and ignores a stale rejection', async () => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const first = deferred();
        const second = deferred();
        const loadHistoryUntil = vi.fn((id) =>
            id === 'old' ? first.promise : second.promise
        );
        const { jumpTo, jumpState } = useScrollJump({
            scrollerRef: ref(null),
            items: ref<Item[]>([]),
            getItemId: (item) => item.id,
            loadHistoryUntil,
        });

        const stale = jumpTo('old');
        await nextTick();
        const active = jumpTo('new');
        await stale;
        expect(loadHistoryUntil.mock.calls).toEqual([
            ['old', 'up'],
            ['new', 'up'],
        ]);

        first.reject(new Error('late failure'));
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(jumpState.value).toMatchObject({
            state: 'waitingForHistory',
            targetId: 'new',
        });
        expect(error).not.toHaveBeenCalled();
        second.resolve();
        await active;
        expect(jumpState.value).toEqual({ state: 'idle' });
    });

    it.each(['throw', 'reject'])('handles an active loader failure (%s)', async (mode) => {
        const error = vi.spyOn(console, 'error').mockImplementation(() => {});
        const failure = new Error('history unavailable');
        const { jumpTo, jumpState } = useScrollJump({
            scrollerRef: ref(null),
            items: ref<Item[]>([]),
            getItemId: (item) => item.id,
            loadHistoryUntil: () => {
                if (mode === 'throw') throw failure;
                return Promise.reject(failure);
            },
        });

        await jumpTo('missing');
        expect(error).toHaveBeenCalledWith(
            '[useScrollJump] Failed to load history:',
            failure
        );
        expect(jumpState.value).toEqual({ state: 'idle' });
    });

    it('jumps when an item arrives even if history loading remains unresolved', async () => {
        const history = deferred();
        const loadHistoryUntil = vi.fn(() => history.promise);
        const scrollToItemKey = vi.fn();
        const items = ref<Item[]>([]);
        const { jumpTo, jumpState } = useScrollJump({
            scrollerRef: ref<Or3ScrollRef>({ scrollToItemKey }),
            items,
            getItemId: (item) => item.id,
            loadHistoryUntil,
        });

        const jump = jumpTo(7, { align: 'center' });
        await nextTick();
        expect(loadHistoryUntil).toHaveBeenCalledTimes(1);
        items.value = [{ id: 7 }];
        await nextTick();
        await nextTick();
        await jump;

        expect(scrollToItemKey).toHaveBeenCalledWith(7, { align: 'center' });
        expect(jumpState.value).toEqual({ state: 'idle' });
    });

    it('observes a target added by an in-place array mutation', async () => {
        const history = deferred();
        const scrollToItemKey = vi.fn();
        const items = ref<Item[]>([]);
        const { jumpTo } = useScrollJump({
            scrollerRef: ref<Or3ScrollRef>({ scrollToItemKey }),
            items,
            getItemId: (item) => item.id,
            loadHistoryUntil: () => history.promise,
        });

        const jump = jumpTo('in-place', { align: 'start' });
        items.value.push({ id: 'in-place' });
        await nextTick();
        await nextTick();
        await jump;

        expect(scrollToItemKey).toHaveBeenCalledWith('in-place', {
            align: 'start',
        });
    });

    it('returns to idle when completed history does not contain the target', async () => {
        const { jumpTo, jumpState } = useScrollJump({
            scrollerRef: ref<Or3ScrollRef | null>(null),
            items: ref<Item[]>([]),
            getItemId: (item) => item.id,
            loadHistoryUntil: async () => undefined,
        });

        await jumpTo('missing');
        expect(jumpState.value).toEqual({ state: 'idle' });
    });
});
