// audioSync/chooseModel.js
// Choosing a separation model file in place of the app's own (stemSplit.js, importModel), from Settings, the split step
// and Bulk stem generation.

import { importModel, splitStatus } from './stemSplit.js';
import { showToast } from '../utils/toast.js';
import { openFileInput } from '../utils/iosPick.js';

/** Where the guide says what file to give and how to make one. */
export const MODEL_GUIDE = 'https://majestictab.zathu.net/guide/original-audio.html#use-your-own-separation-model';

/**
 * Asks for a file and makes it the model. Call from a press, which the file dialog needs.
 * @param {(importing: boolean) => void} [onBusy]
 * @param {() => void} [onDone] the model changed
 */
export function chooseModel({ onBusy, onDone } = {}) {
    const input = document.createElement('input');
    input.type = 'file';
    // Phones have no type for .onnx, and would grey every file out
    if (!/Android|iPhone|iPad/.test(navigator.userAgent)) input.accept = '.onnx';
    input.addEventListener('change', async () => {
        const file = input.files?.[0];
        if (!file) return;
        onBusy?.(true);
        try {
            await importModel(file);
            await splitStatus({ fresh: true });
            onDone?.();
        } catch (e) {
            showToast(String(e?.message || e), 'warning');
        } finally {
            onBusy?.(false);
        }
    });
    openFileInput(input, { ranged: true });
}
