// boardLayout.js
// Where the amp head, the pedals and the patch cable go on the guitar rig's board, from the room it has. Pure: no DOM.
// Three arrangements: a row under the amp, rows above and below it joined by one snaking cable, or one vertical chain.
// A side with no pedals takes no room, so the amp head is in view; with none at all it sits between the two jacks.

export const AMP_HEIGHT = 248;
const GAP = 28;
const NARROW = 520;
const COLUMN_WIDTH = 480;
const STRIP = 70;

/** A tall pedal's width: five knobs need a third column. */
const tallWidth = (knobs) => (knobs > 4 ? 212 : 148);

/**
 * `width` is the room in pixels; `pre` and `post` are the knob counts of the pedals before and after the amp; `open`
 * is the `[where, index]` of the pedal whose knobs show in the vertical chain; `coarse` is a touch screen.
 */
export function boardLayout({ width: W, pre, post, open = null, coarse = false }) {
    const span = (list) => list.reduce((total, knobs) => total + tallWidth(knobs) + GAP, list.length ? -GAP : 0);
    const preW = span(pre);
    const postW = span(post);
    const longest = Math.max(preW, postW);
    const tall = coarse ? 356 : 344;
    const row = (list, x, y) => list.map((knobs) => {
        const at = { x, y, w: tallWidth(knobs), h: tall };
        x += at.w + GAP;
        return at;
    });

    if (W < NARROW) {
        const w = Math.min(W, COLUMN_WIDTH);
        const x = (W - w) / 2;
        const perRow = Math.max(1, Math.floor((w + 4) / 80));
        let y = 40;
        const stack = (list, where) => list.map((knobs, i) => {
            const shown = open?.[0] === where && open[1] === i;
            const at = { x, y, w, h: shown ? STRIP + Math.ceil(knobs / perRow) * 92 + 56 : STRIP };
            y += at.h + 24;
            return at;
        });
        const before = stack(pre, 'pre');
        const amp = { x, y, w };
        y += AMP_HEIGHT + 24;
        const after = stack(post, 'post');
        return {
            kind: 'column', width: W, height: y + 32, amp, pre: before, post: after,
            wire: `M${W / 2} 26V${y}`,
            jacks: { in: { x: W / 2, y: 0, centred: true }, out: { x: W / 2, y: y + 8, centred: true } }
        };
    }

    // The amp alone: the guitar in from the left, the output to the right
    if (!pre.length && !post.length) {
        const w = Math.min(560, W - 160);
        const x = (W - w) / 2;
        const mid = 130;
        return {
            kind: 'amp', width: W, height: AMP_HEIGHT, amp: { x, y: 0, w }, pre: [], post: [],
            wire: `M${x - 64} ${mid}H${x + 8}M${x + w - 8} ${mid}H${x + w + 64}`,
            jacks: { in: { x: x - 72, y: mid + 10 }, out: { x: x + w + 26, y: mid + 10 } }
        };
    }

    if (W >= Math.max(960, 2 * (longest + 114))) {
        const c = W / 2;
        const y = 284;
        const cableY = y + 60;
        const x0 = c - 70 - preW;
        const x1 = c + 70;
        const start = (preW ? x0 : c - 120) - 44;
        const end = x1 + (postW || 50) + 44;
        return {
            kind: 'row', width: W, height: y + tall, amp: { x: c - 280, y: 0, w: 560 },
            pre: row(pre, x0, y), post: row(post, x1, y),
            wire: `M${start} ${cableY}H${c - 40}V240M${c + 40} 240V${cableY}H${end}`,
            jacks: { in: { x: Math.max(0, start - 8), y: cableY + 10 }, out: { x: end - 34, y: cableY + 10 } }
        };
    }

    // A chain longer than the room scrolls sideways rather than squeezing the pedals
    const width = Math.max(W, longest + 120);
    const ampW = Math.min(560, W - 160);
    const amp = { x: (width - ampW) / 2, y: pre.length ? tall + 24 : 0, w: ampW };
    const x0 = Math.max(60, (width - preW) / 2);
    const x1 = Math.max(60, (width - postW) / 2);
    const below = amp.y + AMP_HEIGHT + 28;
    const mid = amp.y + 130;
    const left = amp.x + 8;
    const right = amp.x + ampW - 8;
    // Into the amp: round from the pedals before it, or straight from the guitar
    const into = pre.length
        ? `M${x0 - 40} 60H${width - 12}V${mid}H${right}`
        : `M${amp.x - 64} ${mid}H${left}`;
    // Out of it: on to the pedals after it, or straight to the output. With no pedals before the amp its right side is
    // free, so the cable leaves there and comes back under it
    const out = !post.length
        ? `M${left} ${mid}H${amp.x - 64}`
        : pre.length
            ? `M${left} ${mid}H12V${below + 60}H${x1 + postW + 40}`
            : `M${right} ${mid}H${width - 12}V${below - 14}H12V${below + 60}H${x1 + postW + 40}`;
    return {
        kind: 'snake', width, height: post.length ? below + tall : amp.y + AMP_HEIGHT, amp,
        pre: row(pre, x0, 0), post: row(post, x1, below),
        wire: into + out,
        jacks: {
            in: pre.length ? { x: x0 - 48, y: 70 } : { x: amp.x - 72, y: mid + 10 },
            out: post.length ? { x: x1 + postW + 4, y: below + 70 } : { x: amp.x - 72, y: mid + 10 }
        }
    };
}
