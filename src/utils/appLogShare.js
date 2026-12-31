// appLogShare.js
// Hands the app's log (appLog.js) to the person: the share sheet on a phone or tablet, a saved file elsewhere.

import { appLogText } from './appLog.js';
import { isIOSDevice } from './iosAudioUnlock.js';
import { shareViaAndroid } from './androidSave.js';
import { hasIosSave, shareViaSheet } from './iosSave.js';
import { saveOrDownloadBlob } from '../bulkExport/bulkExportCore.js';

/** True where sharing opens the system's share sheet. */
export const sharesLog = () => Boolean(globalThis.window?.AndroidSave?.share) || isIOSDevice();

export async function shareAppLog() {
    const name = `majestictab-log-${new Date().toISOString().slice(0, 10)}.txt`;
    const file = new File([await appLogText()], name, { type: 'text/plain' });
    try {
        if (await shareViaAndroid(file)) return;
        // The app shows the sheet itself; a browser on an iPhone or iPad has only the web's
        if (isIOSDevice() && hasIosSave()) {
            await shareViaSheet(file);
            return;
        }
        if (isIOSDevice() && navigator.canShare?.({ files: [file] })) {
            await navigator.share({ files: [file] });
            return;
        }
    } catch (err) {
        if (err?.name === 'AbortError') return;   // the sheet was closed
        console.warn('[log] could not share', err);
    }
    await saveOrDownloadBlob(file, name);
}
