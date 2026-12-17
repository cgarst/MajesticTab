// neckLayout.js
// Where each neck goes when every track has its own: the necks share the box one combined neck would take, all at one
// scale and each in its own shape. Pure, in the neck's own units; the reader and the cast both lay out with it.

const GAP = 16;   // between two columns

/**
 * The same, as shares of the box, for the necks that are `shown`; a hidden neck's place is null.
 */
export function placeNecks(heights, shown, width, height) {
    const { cells } = layoutNecks(heights.filter((_, i) => shown[i]), width, height);
    let next = 0;
    return heights.map((_, i) => {
        if (!shown[i]) return null;
        const c = cells[next++];
        return { left: c.x / width, top: c.y / height, width: c.width / width, height: c.height / height };
    });
}

/**
 * @param {number[]} heights each neck's natural height (its width is `width`)
 * @param {number} width the box's width
 * @param {number} height the box's height
 * @returns {{ scale: number, cells: Array<{ x: number, y: number, width: number, height: number }> }}
 */
export function layoutNecks(heights, width, height) {
    const count = heights.length;
    if (!count) return { scale: 0, cells: [] };
    const tallest = Math.max(...heights);
    const grids = heights.map((_, i) => {
        const columns = i + 1;
        const rows = Math.ceil(count / columns);
        const cell = (width - GAP * (columns - 1)) / columns;
        return { columns, rows, cell, scale: Math.min(1, cell / width, height / (rows * tallest)) };
    });
    // The most columns that come near the largest size: the hand bar rows make the box a little taller, which must
    // not move two necks from side by side to stacked
    const largest = Math.max(...grids.map(g => g.scale));
    const best = grids.filter(g => g.scale >= largest * 0.85).pop();
    const { columns, rows, cell, scale } = best;
    const rowHeight = tallest * scale;
    const top = (height - rows * rowHeight) / 2;
    return {
        scale,
        cells: heights.map((h, i) => ({
            x: (i % columns) * (cell + GAP) + (cell - width * scale) / 2,
            y: top + Math.floor(i / columns) * rowHeight,
            width: width * scale,
            height: h * scale,
        })),
    };
}
