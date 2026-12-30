#!/usr/bin/env python3
"""A pack of the Duo fixture with a recording and a backing track, for the screenshots of the Sound panel.

No real recording may be used: both are silent WAV files, synced bar by bar at the fixture's tempo.
`build()` returns the .mpak bytes (`stems=True`: one recording split into silent stems, for the shot that mutes the guitar); run as a script, it prints them as base64 (capture.mjs reads that).
"""
import base64
import hashlib
import io
import json
import struct
import sys
import wave
import zipfile
from pathlib import Path

FIXTURE = "Duo No 2 In G Major.gp5"
TITLE = "Ferdinando Carulli - Rondo and minore"
# the fixture is 2/4 at 84 bpm and plays 170 bars: its first 67, then all 103
BARS, BAR_SECONDS, RATE = 170, 2 * 60 / 84, 8000


def _silence(mark):
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(RATE)
        # one faint sample, so the two files are not the same bytes
        w.writeframes(struct.pack("<h", mark) + bytes(int(BARS * BAR_SECONDS * RATE) * 2))
    return out.getvalue()


def build(stems=False):
    sha = lambda data: hashlib.sha256(data).hexdigest()
    score = (Path(__file__).resolve().parents[2] / "tests" / FIXTURE).read_bytes()
    files = {"score/duo.gp5": score}
    recordings = []
    takes = (("original", "Studio take"),) if stems else (("original", "Studio take"), ("backing", "Backing track"))
    for mark, (role, label) in enumerate(takes, 1):
        audio, path, sync = _silence(mark), f"audio/{label}.wav", f"sync/{role}-gp.json"
        files[path] = audio
        files[sync] = json.dumps({"version": 1, "recording": role, "score": "gp", "anchorType": "bar", "updatedAt": "2026-01-01T00:00:00.000Z",
                                  "points": [round(i * BAR_SECONDS, 3) for i in range(BARS)]}).encode()
        recordings.append({"id": role, "role": role, "label": label, "sources": [{"type": "file", "path": path, "mime": "audio/wav", "sha256": sha(audio)}], "sync": {"gp": sync}})
    if stems:
        parts = []
        for mark, name in enumerate(("Guitar", "Bass", "Drums", "Keys", "Vocals"), 10):
            audio, path = _silence(mark), f"stems/{name}.wav"
            files[path] = audio
            parts.append({"id": name.lower(), "label": name, "stem": {"instrument": name.lower()},
                          "sources": [{"type": "file", "path": path, "mime": "audio/wav", "sha256": sha(audio)}]})
        recordings[0].update(stems=parts, stemsComplete=True)
    files["manifest.json"] = json.dumps({"format": "mpak", "version": 1, "id": "demo-recording-pack", "createdAt": "2026-01-01T00:00:00.000Z",
                                         "generator": {"name": "MajesticTab"}, "song": {"title": TITLE},
                                         "scores": [{"id": "gp", "path": "score/duo.gp5", "format": "gp5", "sha256": sha(score), "name": FIXTURE}],
                                         "recordings": recordings}).encode()
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_STORED) as z:
        for name, data in files.items():
            z.writestr(name, data)
    return out.getvalue()


if __name__ == "__main__":
    print(base64.b64encode(build(stems="--stems" in sys.argv)).decode())
