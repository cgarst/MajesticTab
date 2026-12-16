// cleanup.js
// The pure part of "Scan pages" (pageScanDialog.js): evens out the light on a photographed page, and sizes and names the
// PDF made from the pages. No DOM, so it runs in the Node tests.

/** A PDF page's width in points (US letter). The PDF reader's detectors are sized for a page about this wide. */
export const PAGE_WIDTH_PT = 612;

// The page is read in square cells this fraction of its width: small enough to follow a shadow, large enough that a cell
// always holds some paper.
const CELL_FRACTION = 1 / 64;
// After the light is evened out, paper is near 255. Values at or below BLACK become ink, at or above WHITE become paper.
const BLACK = 90;
const WHITE = 215;

const luma = (d, i) => (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;

/** The paper's brightness in each cell: the 90th percentile of its pixels, so print does not count. */
function paperByCell(data, width, height, cell) {
    const cols = Math.ceil(width / cell), rows = Math.ceil(height / cell);
    const paper = new Float32Array(cols * rows);
    const histogram = new Uint32Array(256);
    for (let row = 0; row < rows; row++) {
        for (let col = 0; col < cols; col++) {
            histogram.fill(0);
            let count = 0;
            for (let y = row * cell; y < Math.min(height, (row + 1) * cell); y += 2) {
                for (let x = col * cell; x < Math.min(width, (col + 1) * cell); x += 2) {
                    histogram[luma(data, (y * width + x) * 4)]++;
                    count++;
                }
            }
            let value = 255;
            for (let seen = 0; value > 0; value--) {
                seen += histogram[value];
                if (seen >= count * 0.1) break;
            }
            paper[row * cols + col] = value;
        }
    }
    return { paper, cols, rows };
}

/** Each cell takes the brightest paper of its neighbourhood (a cell full of ink is not dark paper), then the average of it. */
function smooth({ paper, cols, rows }) {
    const pass = (source, pick) => {
        const out = new Float32Array(source.length);
        for (let row = 0; row < rows; row++) {
            for (let col = 0; col < cols; col++) {
                const near = [];
                for (let r = Math.max(0, row - 1); r <= Math.min(rows - 1, row + 1); r++) {
                    for (let c = Math.max(0, col - 1); c <= Math.min(cols - 1, col + 1); c++) near.push(source[r * cols + c]);
                }
                out[row * cols + col] = pick(near);
            }
        }
        return out;
    };
    const brightest = pass(paper, (near) => Math.max(...near));
    return pass(brightest, (near) => near.reduce((sum, v) => sum + v, 0) / near.length);
}

/**
 * Turns a photographed page into an evenly lit grey one, in place.
 * @param {Uint8ClampedArray} data  RGBA pixels
 */
export function cleanPage(data, width, height) {
    const cell = Math.max(8, Math.round(width * CELL_FRACTION));
    const grid = paperByCell(data, width, height, cell);
    const { cols, rows } = grid;
    const paper = smooth(grid);
    // Between cell centres the paper's brightness is interpolated, so no cell edges show
    const at = (position, count) => {
        const p = Math.min(count - 1, Math.max(0, position / cell - 0.5));
        const low = Math.floor(p);
        return [low, Math.min(count - 1, low + 1), p - low];
    };
    const columns = Array.from({ length: width }, (_, x) => at(x + 0.5, cols));
    for (let y = 0; y < height; y++) {
        const [r0, r1, fy] = at(y + 0.5, rows);
        for (let x = 0; x < width; x++) {
            const [c0, c1, fx] = columns[x];
            const top = paper[r0 * cols + c0] * (1 - fx) + paper[r0 * cols + c1] * fx;
            const bottom = paper[r1 * cols + c0] * (1 - fx) + paper[r1 * cols + c1] * fx;
            const background = Math.max(1, top * (1 - fy) + bottom * fy);
            const i = (y * width + x) * 4;
            const flat = (luma(data, i) * 255) / background;
            const value = ((flat - BLACK) * 255) / (WHITE - BLACK);
            data[i] = data[i + 1] = data[i + 2] = value;   // the clamped array keeps it within 0 to 255
            data[i + 3] = 255;
        }
    }
}

/** The PDF page for an image of this size, in points: always PAGE_WIDTH_PT wide, and as tall as the image's shape. */
export function pageSize(width, height) {
    return [PAGE_WIDTH_PT, Math.round((PAGE_WIDTH_PT * height) / width)];
}

/** The file name of the PDF saved under this title. */
export function scanFileName(title) {
    const clean = String(title ?? '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
    return `${clean.slice(0, 120) || 'Scanned tab'}.pdf`;
}

/** What a picture is by its first bytes, whatever its name says; '' when not one of these. */
export function pictureType(bytes) {
    const text = (from, to) => String.fromCharCode(...bytes.subarray(from, to));
    if (bytes[0] === 0xFF && bytes[1] === 0xD8 && bytes[2] === 0xFF) return 'image/jpeg';
    if (bytes[0] === 0x89 && text(1, 4) === 'PNG') return 'image/png';
    if (text(0, 4) === 'GIF8') return 'image/gif';
    if (text(0, 2) === 'BM') return 'image/bmp';
    if (text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP') return 'image/webp';
    if (text(4, 8) === 'ftyp' && /^(heic|heix|hevc|heim|heis|mif1|msf1)$/.test(text(8, 12))) return 'image/heic';
    return '';
}

/** @param {string} why  'unread' when the file's bytes could not be read, else its pictureType() */
export function pictureError(name, why) {
    if (why === 'unread') return `Could not read "${name}". Save it to this device, then choose it again.`;
    if (why === 'image/heic') return `"${name}" is a HEIC picture, which this device can't open. Save it as a JPEG or PNG.`;
    return `Could not open "${name}" as a picture. Use a JPEG or PNG.`;
}

/** An open book: the outlined area is clearly wider than tall. */
export function isSpread({ topLeft, topRight, bottomRight, bottomLeft }) {
    const side = (a, b) => Math.hypot(b.x - a.x, b.y - a.y);
    return side(topLeft, topRight) + side(bottomLeft, bottomRight) > 1.15 * (side(topLeft, bottomLeft) + side(topRight, bottomRight));
}

/**
 * Where to cut a flattened spread: the column near the middle where the paper is darkest (the shadow at the spine), or the
 * middle when there is no shadow. A column is judged by its paper, so a bar line does not count as one.
 */
export function findGutter(data, width, height) {
    const middle = Math.floor(width / 2);
    const paper = (x) => {
        const values = [];
        for (let y = Math.floor(height * 0.1); y < height * 0.9; y += 2) {
            const i = (y * width + x) * 4;
            values.push(data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114);
        }
        values.sort((a, b) => a - b);
        return values[Math.floor(values.length * 0.9)];
    };
    const columns = [];
    for (let x = Math.floor(width * 0.4); x <= width * 0.6; x++) columns.push({ x, value: paper(x) });
    const darkest = columns.reduce((a, b) => (b.value < a.value ? b : a));
    const typical = columns.map((c) => c.value).sort((a, b) => a - b)[Math.floor(columns.length / 2)];
    return typical - darkest.value > 6 ? darkest.x : middle;
}
