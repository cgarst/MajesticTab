// scanner.js
// Images in, PDF out, for "Scan pages" (pageScanDialog.js). Finding the page in a photo and flattening it is Scanic
// (MIT, by marquaye), loaded when first used. Only its classical detector is used: the other one downloads a model.

import { cleanPage, pageSize, pictureType, pictureError, findGutter } from './cleanup.js';

/** The longest side kept of a picture, and the widest page written into the PDF. */
const SOURCE_MAX_PX = 3000;
const PAGE_MAX_PX = 2000;
const JPEG_QUALITY = 0.85;

let scanic = null;
export function loadScanic() {
    scanic ||= import('https://cdn.jsdelivr.net/npm/scanic@1.8.0/dist/scanic.js').catch((error) => { scanic = null; throw error; });
    return scanic;
}

function canvasOf(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width));
    canvas.height = Math.max(1, Math.round(height));
    return canvas;
}

const jpegOf = (canvas) => new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('Could not read that picture.'))), 'image/jpeg', JPEG_QUALITY);
});

/** A picture file or blob as a canvas, upright by its camera orientation and no larger than SOURCE_MAX_PX. */
export async function canvasFromImage(file) {
    // Read first: a picture picked from a cloud-backed gallery can fail here, which is not a decoding problem
    let bytes;
    try { bytes = new Uint8Array(await file.arrayBuffer()); } catch (cause) { throw new Error(pictureError(file.name, 'unread'), { cause }); }
    const type = pictureType(bytes);
    const bitmap = await decode(new Blob([bytes], { type })).catch((cause) => { throw new Error(pictureError(file.name, type), { cause }); });
    const scale = Math.min(1, SOURCE_MAX_PX / Math.max(bitmap.width, bitmap.height));
    const canvas = canvasOf(bitmap.width * scale, bitmap.height * scale);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close?.();
    return canvas;
}

/** createImageBitmap, or an image element where a web view's createImageBitmap refuses what it can still show. */
async function decode(blob) {
    try {
        return await createImageBitmap(blob, { imageOrientation: 'from-image' });
    } catch {
        const url = URL.createObjectURL(blob);
        try {
            const image = new Image();
            image.src = url;
            await image.decode();   // an image element turns itself upright too
            return image;
        } finally { URL.revokeObjectURL(url); }
    }
}

export const storeCanvas = jpegOf;

/** A quarter turn clockwise. */
export function rotateCanvas(source) {
    const canvas = canvasOf(source.height, source.width);
    const ctx = canvas.getContext('2d');
    ctx.translate(canvas.width, 0);
    ctx.rotate(Math.PI / 2);
    ctx.drawImage(source, 0, 0);
    return canvas;
}

export function wholeImageCorners({ width, height }) {
    return { topLeft: { x: 0, y: 0 }, topRight: { x: width, y: 0 }, bottomRight: { x: width, y: height }, bottomLeft: { x: 0, y: height } };
}

/** The page's corners in the picture, or the whole picture when no page is found (a screenshot, a flat scan). */
export async function findCorners(canvas) {
    const { scanDocument } = await loadScanic();
    const found = await scanDocument(canvas, { mode: 'detect', minDetectionConfidence: 0.5 });
    return found?.success && found.corners ? { corners: found.corners, found: true } : { corners: wholeImageCorners(canvas), found: false };
}

/**
 * The area between the corners, flattened: one page, or two when it is an open book (`split`). Each is a JPEG as
 * photographed and one with the light evened out.
 */
export async function flattenPage(canvas, corners, split = false) {
    const { extractDocument } = await loadScanic();
    const result = await extractDocument(canvas, corners, { output: 'canvas' });
    if (!result?.success || !result.output) throw new Error('Could not flatten that page. Check the corners.');
    const flat = result.output;
    if (!split) return [await finishPage(flat, 0, flat.width)];
    const all = flat.getContext('2d').getImageData(0, 0, flat.width, flat.height);
    const gutter = findGutter(all.data, flat.width, flat.height);
    return [await finishPage(flat, 0, gutter), await finishPage(flat, gutter, flat.width - gutter)];
}

async function finishPage(flat, left, width) {
    const scale = Math.min(1, PAGE_MAX_PX / width);
    const page = canvasOf(width * scale, flat.height * scale);
    const ctx = page.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(flat, left, 0, width, flat.height, 0, 0, page.width, page.height);
    const original = await jpegOf(page);
    const image = ctx.getImageData(0, 0, page.width, page.height);
    cleanPage(image.data, page.width, page.height);
    ctx.putImageData(image, 0, 0);
    return { original, cleaned: await jpegOf(page), width: page.width, height: page.height };
}

/**
 * @param {Array<{blob: Blob, width: number, height: number}>} pages  in order
 * @returns {Promise<Uint8Array>} a PDF with one page per picture
 */
export async function buildPdf(pages, title) {
    const lib = globalThis.PDFLib;
    if (!lib?.PDFDocument) throw new Error('Could not make the PDF.');
    const pdf = await lib.PDFDocument.create();
    pdf.setTitle(title);
    for (const { blob, width, height } of pages) {
        const image = await pdf.embedJpg(await blob.arrayBuffer());
        const [w, h] = pageSize(width, height);
        pdf.addPage([w, h]).drawImage(image, { x: 0, y: 0, width: w, height: h });
    }
    return pdf.save();
}
