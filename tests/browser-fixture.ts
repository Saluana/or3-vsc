import { createApp, defineComponent, h, nextTick, ref } from 'vue';
import Or3Scroll from '../src/lib/components/Or3Scroll.vue';

const frame = () =>
    new Promise<void>((resolve) =>
        requestAnimationFrame(() => setTimeout(resolve, 0))
    );
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const check = (condition: unknown, message: string) => {
    if (!condition) throw new Error(message);
};

Object.assign(window, {
    async __scrollRegression(aboveViewport: boolean) {
        const errors: string[] = [];
        const onError = (event: ErrorEvent) => errors.push(event.message);
        window.addEventListener('error', onError);
        const root = document.querySelector<HTMLElement>('#app')!;
        const api = ref<any>();
        const items = Array.from({ length: 60 }, (_, id) => ({
            id,
            height: id === 10 ? 2200 : 200
        }));
        const giantHeight = ref(2200);
        const Row = defineComponent({
            props: ['item'],
            setup: (props) => () =>
                h(
                    'div',
                    {
                        style: {
                            height: `${props.item.id === 10 ? giantHeight.value : props.item.height}px`
                        }
                    },
                    String(props.item.id)
                )
        });
        const app = createApp({
            render: () =>
                h(
                    Or3Scroll,
                    {
                        ref: api,
                        items,
                        itemKey: 'id',
                        estimateHeight: 200,
                        overscan: 200,
                        maintainBottom: false,
                        style: 'height:600px;width:500px'
                    },
                    { default: ({ item }: any) => h(Row, { item }) }
                )
        });
        const samples: unknown[] = [];
        try {
            app.mount(root);
            await nextTick();
            api.value.scrollToIndex(aboveViewport ? 11 : 10);
            await pause(250);
            const scroller = root.querySelector<HTMLElement>('.or3-scroll')!;
            const snapshot = () => {
                const viewport = scroller.getBoundingClientRect();
                const rows = [
                    ...scroller.querySelectorAll<HTMLElement>(
                        '.or3-scroll-item'
                    )
                ];
                const first = rows.find(
                    (row) =>
                        row.getBoundingClientRect().bottom > viewport.top + 1
                )!;
                return {
                    gap: Math.max(
                        0,
                        viewport.top +
                            scroller.clientHeight -
                            Math.max(
                                ...rows.map(
                                    (row) => row.getBoundingClientRect().bottom
                                )
                            )
                    ),
                    anchor: first.dataset.index,
                    offset: first.getBoundingClientRect().top - viewport.top,
                    mounted: rows.map((row) => row.dataset.index)
                };
            };
            const before = snapshot();
            for (let index = 0; index < 5; index++) {
                const giant = scroller.querySelector<HTMLElement>(
                    '[data-index="10"] > div'
                )!;
                check(
                    giant,
                    'the overscanned collapsing row must remain mounted'
                );
                giantHeight.value = 40;
                await nextTick();
                await frame();
                const collapsed = snapshot();
                samples.push(collapsed);
                check(
                    collapsed.gap <= 1,
                    `a collapsed row painted an empty ${collapsed.gap}px strip`
                );
                check(
                    collapsed.anchor === before.anchor &&
                        Math.abs(collapsed.offset - before.offset) <= 1,
                    `collapse must retain the visible anchor: ${JSON.stringify({ before, collapsed })}`
                );
                await frame();
                giantHeight.value = 2200;
                await nextTick();
                await frame();
                await frame();
            }
            check(
                !errors.some((error) => /ResizeObserver/i.test(error)),
                `observer delivery loop: ${errors.join('; ')}`
            );
            return { aboveViewport, samples, errors };
        } finally {
            app.unmount();
            window.removeEventListener('error', onError);
        }
    }
});

// Simulate WebKit's touch and momentum phases while allowing the browser's
// real ResizeObserver and scroll clamping to drive all layout changes.
Object.assign(window, {
    async __scrollTouchEdges() {
        const root = document.querySelector<HTMLElement>('#app')!;
        const rows = Array.from({ length: 30 }, (_, id) => ({ id }));
        const app = createApp({
            render: () => h(Or3Scroll, {
                items: rows, itemKey: 'id', estimateHeight: 160, overscan: 450,
                paddingTop: 28, paddingBottom: 160, maintainBottom: true,
                style: 'height:580px;width:360px',
            }, { default: ({ item }: any) => h('div', { style: 'height:160px' }, String(item.id)) }),
        });
        try {
            app.mount(root);
            await pause(200);
            const list = root.querySelector<HTMLElement>('.or3-scroll')!;
            const row = (index: number) =>
                list.querySelector<HTMLElement>(`[data-index="${index}"]`)!;
            const move = async (top: number) => {
                list.scrollTop = top;
                await frame();
                await frame();
            };
            list.dispatchEvent(new Event('touchstart'));
            await move(400);
            const y = (index: number) =>
                row(index).getBoundingClientRect().top - list.getBoundingClientRect().top;
            const anchor = y(2);
            row(1).style.height = '360px';
            await frame();
            await frame();
            check(Math.abs(y(2) - anchor) <= 1, 'measuring an earlier row moved the anchor');
            check(list.scrollTop === 400, 'measuring growth wrote to native scrollTop');
            // Two image-sized corrections during one gesture. Check screen
            // coordinates across the handoff as scrollTop itself can change.
            row(0).style.height = '560px';
            await frame();
            await frame();
            check(Math.abs(y(2) - anchor) <= 1, 'second image moved the anchor');
            const travel: number[] = [];
            for (let step = 0; step < 12; step++) {
                const beforeY = y(2);
                await move(list.scrollTop - 36);
                const distance = y(2) - beforeY;
                travel.push(distance);
                check(Math.abs(distance - 36) <= 1, `image fling moved ${distance}px for a 36px step`);
            }
            check(Math.abs(list.scrollTop - 568) <= 1, 'lost accumulated image height');
            await move(0);
            const firstY = y(0);
            check(Math.abs(firstY - 28) <= 1, 'first message clipped at physical top');
            list.dispatchEvent(new Event('touchend'));
            await pause(220);
            check(list.scrollTop === 0 && Math.abs(y(0) - 28) <= 1, 'release moved away from top');

            list.dispatchEvent(new Event('touchstart'));
            await move(list.scrollHeight - list.clientHeight - 180);
            const before = list.scrollTop;
            row(29).style.height = '570px';
            await frame();
            await frame();
            check(list.scrollTop === before, 'tail growth moved the native viewport');
            await move(list.scrollHeight);
            const clearance = list.getBoundingClientRect().bottom - row(29).getBoundingClientRect().bottom;
            check(Math.abs(clearance - 160) <= 1, 'composer obscures the growing reply');
            list.dispatchEvent(new Event('touchend'));
            await pause(220);
            check(list.scrollHeight - list.clientHeight - list.scrollTop <= 1, 'release moved away from bottom');
            return { firstY, clearance, travel };
        } finally {
            app.unmount();
        }
    }
});

// Cached views leave the document and come back. The browser reports 0px for
// every row meanwhile, which must not replace the measured geometry.
Object.assign(window, {
    async __scrollHiddenList() {
        const root = document.querySelector<HTMLElement>('#app')!;
        const rows = Array.from({ length: 40 }, (_, id) => ({ id }));
        const host = document.createElement('div');
        root.append(host);
        const app = createApp({
            render: () => h(Or3Scroll, {
                items: rows, itemKey: 'id', estimateHeight: 160, overscan: 600,
                maintainBottom: true, style: 'height:580px;width:360px',
            }, { default: ({ item }: any) => h('div', { style: `height:${300 + item.id * 7}px` }, String(item.id)) }),
        });
        try {
            app.mount(host);
            await pause(200);
            const list = host.querySelector<HTMLElement>('.or3-scroll')!;
            const track = list.querySelector<HTMLElement>('.or3-scroll-track')!;
            list.dispatchEvent(new WheelEvent('wheel', { deltaY: -100 }));
            list.scrollTop -= 1500;
            await pause(300);
            const height = track.style.height;
            const top = list.scrollTop;
            for (const hide of [
                () => { document.createElement('div').append(host); },
                () => { host.style.display = 'none'; },
            ]) {
                hide();
                await pause(80);
                check(track.style.height === height, `hidden list changed its track from ${height} to ${track.style.height}`);
                host.style.display = '';
                root.append(host);
                // The browser drops a detached element's offset. Its owner restores it.
                list.scrollTop = top;
                await pause(80);
                check(Math.abs(list.scrollTop - top) <= 1, `position moved from ${top} to ${list.scrollTop}`);
            }
            return { height, top };
        } finally {
            app.unmount();
            host.remove();
        }
    }
});
