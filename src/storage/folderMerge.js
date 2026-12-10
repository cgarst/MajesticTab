// storage/folderMerge.js
// Merges two album folders or two artist folders of the folder library into one: what Edit album and Edit artist offer when the name already belongs to another folder.
//   PLAN   `planFolderMerge` breaks the merge into whole-folder moves (non-colliding albums, songs, books) and song combines (songs that exist in both), without writing.
//   WRITE  `runFolderMerge` applies a plan only with `confirmed: true`: moves run first (rolling back completed moves on failure), then unfiled files, then song combines.
import { moveFile, ConflictError } from './contract.js';
import { foldName, layoutNameProblems, uniqueName } from './layoutNames.js';
import { planFolderMove, runFolderMove, folderLevel, isInside } from './pathMove.js';
import { planSongCombine, runSongCombine } from './songCombine.js';

const RESERVED_TOP = new Set(['_library']);
const CUSTOM = 'Custom Music';
const segs = (p) => String(p).split('/');
const baseName = (p) => p.slice(p.lastIndexOf('/') + 1);

/**
 * Plans merging the album or artist folder `from` into the existing folder `to` (same level).
 * @returns { ok, problems, from, to, level, moves, fileMoves, combines, songMoves, songs, bytes, count, combineCount }
 */
export async function planFolderMerge(store, { files, known = [], roots = [], from, to }) {
    const problems = [];
    const fromSegs = segs(from);
    let toSegs = segs(String(to ?? '').replace(/\/+$/, ''));
    const level = folderLevel(from);
    const sourceFiles = (files || []).filter((f) => isInside(f.path, from));
    const sourceSet = new Set(sourceFiles.map((f) => f.path));
    const others = [...new Set([...(known || []), ...(files || []).map((f) => f.path)])].filter((p) => !sourceSet.has(p));

    if (!sourceFiles.length) problems.push('nothing-there');
    if (level !== 'artist' && level !== 'album') problems.push('depth');
    if (RESERVED_TOP.has(foldName(fromSegs[0])) || RESERVED_TOP.has(foldName(toSegs[0]))) problems.push('reserved');
    if (foldName(fromSegs[0]) === foldName(CUSTOM) || foldName(toSegs[0]) === foldName(CUSTOM)) problems.push('reserved');
    if (toSegs.length !== fromSegs.length) problems.push('depth');
    for (const s of toSegs) for (const code of layoutNameProblems(s, { kind: 'folder' })) if (!problems.includes(`name:${code}`)) problems.push(`name:${code}`);

    if (!problems.length) {
        // Adopt the spelling of the existing target folder (and its ancestor)
        for (let i = 0; i < toSegs.length; i++) {
            const prefix = toSegs.slice(0, i + 1).join('/');
            const hit = others.find((p) => foldName(p) === foldName(prefix) || foldName(p).startsWith(`${foldName(prefix)}/`));
            if (hit) toSegs = [...segs(hit).slice(0, i + 1), ...toSegs.slice(i + 1)];
        }
    }
    const target = toSegs.join('/');
    if (!problems.length) {
        if (foldName(target) === foldName(from)) problems.push('same-path');
        for (let i = 1; i <= toSegs.length; i++) {
            const anc = toSegs.slice(0, i).join('/');
            if (others.some((p) => foldName(p) === foldName(anc))) { problems.push('parent-is-file'); break; }
        }
        if (!others.some((p) => isInside(p, target))) problems.push('nothing-there');
    }

    const moves = [];
    const fileMoves = [];
    const combines = [];
    const songMoves = [];

    const planAlbum = async (albFrom, albTo) => {
        const albSongs = roots.filter((r) => r.kind === 'song' && !r.parentBook && isInside(r.path, albFrom));
        for (const s of albSongs) {
            const name = baseName(s.path);
            const dst = `${albTo}/${name}`;
            const existing = roots.find((r) => foldName(r.path) === foldName(dst));
            if (existing) {
                const plain = existing.kind === 'song' && !existing.parentBook && !roots.some((r) => r !== existing && isInside(r.path, existing.path));
                if (!plain) { problems.push('exists'); continue; }
                const c = await planSongCombine(store, { from: s.path, to: existing.path });
                if (!c.ok) { problems.push(...c.problems); continue; }
                combines.push({ from: s.path, to: existing.path, plan: c });
                songMoves.push({ from: s.path, to: existing.path });
            } else if (others.some((p) => isInside(p, dst))) {
                problems.push('exists');
            } else {
                const m = planFolderMove({ files: sourceFiles, known: others, roots, from: s.path, to: dst, books: false });
                if (!m.ok) { problems.push(...m.problems); continue; }
                moves.push(m);
                songMoves.push({ from: s.path, to: m.to });
            }
        }

        const albBooks = roots.filter((r) => r.kind === 'book' && isInside(r.path, albFrom));
        const booksDir = `${albTo}/Books`;
        const takenBooks = new Set(others.filter((p) => foldName(p).startsWith(`${foldName(booksDir)}/`)).map((p) => foldName(segs(p)[3])));
        for (const b of albBooks) {
            const name = baseName(b.path);
            const nextName = takenBooks.has(foldName(name)) ? uniqueName(name, takenBooks, { kind: 'folder' }) : name;
            takenBooks.add(foldName(nextName));
            const dst = `${booksDir}/${nextName}`;
            const m = planFolderMove({ files: sourceFiles, known: others, roots, from: b.path, to: dst, books: true });
            if (!m.ok) { problems.push(...m.problems); continue; }
            moves.push(m);
            songMoves.push({ from: b.path, to: m.to });
        }

        // Any unfiled files directly under albFrom (not inside any song or book root)
        const covered = [...albSongs.map((r) => r.path), ...albBooks.map((r) => r.path)];
        const unfiled = sourceFiles.filter((f) => isInside(f.path, albFrom) && !covered.some((c) => isInside(f.path, c)));
        if (unfiled.length) {
            const takenFiles = new Set(others.filter((p) => isInside(p, albTo)).map((p) => foldName(p.slice(albTo.length + 1))));
            for (const f of unfiled) {
                const rel = f.path.slice(albFrom.length + 1);
                const slash = rel.lastIndexOf('/');
                const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';
                const base = slash >= 0 ? rel.slice(slash + 1) : rel;
                const inDir = new Set([...takenFiles].filter((p) => p.startsWith(foldName(dir))).map((p) => p.slice(dir.length)));
                const nextRel = takenFiles.has(foldName(rel)) ? `${dir}${uniqueName(base, inDir, { kind: 'file' })}` : rel;
                takenFiles.add(foldName(nextRel));
                fileMoves.push({ from: f.path, to: `${albTo}/${nextRel}`, version: f.version, size: f.size ?? 0 });
            }
        }
    };

    if (!problems.length) {
        if (level === 'album') {
            await planAlbum(from, target);
        } else {
            const albSegs = [...new Set(sourceFiles.map((f) => segs(f.path)[1]).filter(Boolean))];
            for (const albSeg of albSegs) {
                const albFrom = `${from}/${albSeg}`;
                const albTo = `${target}/${albSeg}`;
                const existingHit = others.find((p) => foldName(p).startsWith(`${foldName(albTo)}/`));
                if (existingHit) {
                    const existingAlb = segs(existingHit).slice(0, 2).join('/');
                    await planAlbum(albFrom, existingAlb);
                } else {
                    const m = planFolderMove({ files: sourceFiles, known: others, roots, from: albFrom, to: albTo, books: true });
                    if (!m.ok) { problems.push(...m.problems); continue; }
                    moves.push(m);
                    songMoves.push({ from: albFrom, to: m.to });
                }
            }
        }
    }

    const unique = [...new Set(problems)];
    const songs = roots.filter((r) => isInside(r.path, from) && r.kind === 'song').map((r) => r.path);
    const bytes = moves.reduce((n, m) => n + m.bytes, 0) + fileMoves.reduce((n, f) => n + f.size, 0) + combines.reduce((n, c) => n + c.plan.bytes, 0);
    const count = moves.reduce((n, m) => n + m.count, 0) + fileMoves.length + combines.reduce((n, c) => n + c.plan.count, 0);
    return {
        ok: unique.length === 0,
        problems: unique,
        from,
        to: target,
        level,
        moves: unique.length ? [] : moves,
        fileMoves: unique.length ? [] : fileMoves,
        combines: unique.length ? [] : combines,
        songMoves: unique.length ? [] : songMoves,
        songs,
        bytes,
        count,
        combineCount: unique.length ? 0 : combines.length,
    };
}

/**
 * Applies a folder merge plan, only with `confirmed: true`.
 * Runs whole-folder moves first (rolling back completed moves if one fails), then unfiled files, then song combines.
 */
export async function runFolderMerge(store, plan, { confirmed = false, typed = {} } = {}) {
    if (confirmed !== true) return { ok: false, reason: 'not-confirmed', moved: [] };
    if (!plan?.ok) return { ok: false, reason: 'plan', problems: plan?.problems || [], moved: [] };

    const moved = [];
    const completedMoves = [];
    for (const m of plan.moves) {
        const res = await runFolderMove(store, m, { confirmed: true });
        if (!res.ok) {
            const stuck = [...(res.stuck || [])];
            for (const prev of [...completedMoves].reverse()) {
                for (const f of [...prev.files].reverse()) {
                    try { await moveFile(store, f.to, f.from); } catch { stuck.push(f.to); }
                }
            }
            return { ok: false, reason: res.reason, message: res.message, moved: stuck, rolledBack: stuck.length === 0 && res.rolledBack !== false, stuck };
        }
        completedMoves.push(m);
        moved.push(...res.moved);
    }

    const doneFiles = [];
    try {
        for (const f of plan.fileMoves) {
            await moveFile(store, f.from, f.to, { ifVersion: f.version });
            doneFiles.push(f);
            moved.push(f.to);
        }
    } catch (err) {
        const stuck = [];
        for (const f of [...doneFiles].reverse()) { try { await moveFile(store, f.to, f.from); } catch { stuck.push(f.to); } }
        for (const prev of [...completedMoves].reverse()) {
            for (const f of [...prev.files].reverse()) {
                try { await moveFile(store, f.to, f.from); } catch { stuck.push(f.to); }
            }
        }
        return { ok: false, reason: err instanceof ConflictError ? 'changed' : 'error', message: err?.message || String(err), moved: stuck, rolledBack: stuck.length === 0, stuck };
    }

    for (const c of plan.combines) {
        const res = await runSongCombine(store, c.plan, { confirmed: true, typed });
        if (!res.ok) {
            return { ok: false, reason: res.reason, message: res.message, moved, rolledBack: false, stuck: res.stuck || [] };
        }
        moved.push(...res.moved);
    }

    return { ok: true, moved, combined: plan.combines.length };
}
