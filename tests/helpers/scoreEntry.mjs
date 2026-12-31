// A score entry for a test pack's manifest: path, format (from the extension) and sha256.
import { sha256 } from '../../src/utils/sha256.js';

const EXT_FORMAT = { atex: 'alphatex', mid: 'midi' };
export async function scoreEntry(path, bytes) {
    const ext = path.split('.').pop().toLowerCase();
    return { path, format: EXT_FORMAT[ext] ?? ext, sha256: await sha256(bytes) };
}
