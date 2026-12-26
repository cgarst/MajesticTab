# Splits 44.1 kHz stereo audio into six stems with htdemucs_6s on tinygrad's Metal backend. No numpy, no compiler.
# The processing follows MajesticTab's build/tauri/src-tauri/separator (spec.rs, chunks.rs), which ports Demucs 4.0.1
# by Meta Platforms, Inc. and affiliates (MIT License, github.com/facebookresearch/demucs): spectrogram, inverse,
# 25% overlapped segments with linear fades.
import array, ctypes, json, math, os, struct, sys, time, traceback

PARAMS = json.loads(os.environ.get("SCRIPTING_QUERY_PARAMETERS") or "{}")
sys.path.insert(0, PARAMS["packages"])   # the bundled tinygrad 0.11.0, changes for iOS marked "iOS:"
os.environ.update(METAL="1", METAL_DIRECT="0", CACHELEVEL="0", LRU="0")

SEGMENT, BINS, FRAMES, N_FFT, HOP, RATE = 343_980, 2048, 336, 4096, 1024, 44100
OVERLAP = SEGMENT // 4
STRIDE = SEGMENT - OVERLAP
PAD = HOP // 2 * 3
PADDED = SEGMENT + PAD + (PAD + FRAMES * HOP - SEGMENT)
CENTER = N_FFT // 2
ALL_FRAMES = 1 + PADDED // HOP
NAMES = ["drums", "bass", "other", "vocals", "guitar", "piano"]

LOG = None


def status(value):
    """What the script reads while this runs."""
    with open(PARAMS["status"] + ".part", "w") as f:
        json.dump(value, f)
    os.replace(PARAMS["status"] + ".part", PARAMS["status"])


class Cancelled(Exception):
    pass


def check():
    if os.path.exists(PARAMS["cancel"]):
        raise Cancelled()


def log(*parts):
    line = " ".join(str(p) for p in parts)
    print(line, flush=True)
    if LOG:
        with open(LOG, "a") as f:
            f.write(line + "\n")


def tensor(values, *shape):
    from tinygrad import Tensor
    return Tensor(values.tobytes(), dtype="float32").reshape(shape).realize()


def raw(t):
    return bytes(t.contiguous().realize().data())


class Spectrogram:
    def __init__(self):
        from tinygrad import Tensor
        window = array.array("f", (0.5 - 0.5 * math.cos(2 * math.pi * i / N_FFT) for i in range(N_FFT)))
        self.window = tensor(window, N_FFT)
        # angle of bin k at sample n, reduced before going to floats so it stays exact
        k = Tensor.arange(BINS).reshape(BINS, 1)
        n = Tensor.arange(N_FFT).reshape(1, N_FFT)
        angle = ((k * n) % N_FFT).float() * (2 * math.pi / N_FFT)
        self.cos = angle.cos().realize()
        self.sin = angle.sin().realize()
        # an inverse real FFT counts every bin twice except the first
        self.twice = tensor(array.array("f", [1.0] + [2.0] * (BINS - 1)), BINS, 1)
        envelope = [0.0] * (ALL_FRAMES * HOP + N_FFT)
        squares = [w * w for w in window]
        for t in range(ALL_FRAMES):
            at = t * HOP
            envelope[at:at + N_FFT] = [a + b for a, b in zip(envelope[at:at + N_FFT], squares)]
        first = CENTER + PAD
        self.envelope = tensor(array.array("f", envelope[first:first + SEGMENT]), SEGMENT)

    def magnitude(self, channels):
        """channels: two array('f') of SEGMENT samples. Gives [1, 4, BINS, FRAMES]."""
        def reflect(x, left, right):
            n = len(x)
            return x[left:0:-1] + x + x[n - 2:n - 2 - right:-1]

        frames = array.array("f")
        for audio in channels:
            padded = reflect(reflect(audio, PAD, PADDED - SEGMENT - PAD), CENTER, CENTER)
            for t in range(FRAMES):
                start = (t + 2) * HOP
                frames += padded[start:start + N_FFT]
        frames = tensor(frames, 2 * FRAMES, N_FFT) * self.window
        re = (frames.dot(self.cos.T) / 64).reshape(2, FRAMES, BINS)
        im = (-frames.dot(self.sin.T) / 64).reshape(2, FRAMES, BINS)
        return re.stack(im, dim=1).permute(0, 1, 3, 2).reshape(1, 4, BINS, FRAMES).contiguous().realize()

    def inverse(self, spec):
        """spec: [1, 6, 4, BINS, FRAMES]. Gives [12, SEGMENT]: each source's left then right."""
        s = spec.reshape(6, 2, 2, BINS, FRAMES)
        re = s[:, :, 0].permute(0, 1, 3, 2).reshape(12 * FRAMES, BINS).contiguous()
        im = s[:, :, 1].permute(0, 1, 3, 2).reshape(12 * FRAMES, BINS).contiguous()
        cos = (self.cos * self.twice).contiguous()
        sin = (self.sin * self.twice).contiguous()
        frames = ((re.dot(cos) - im.dot(sin)) / 64 * self.window).reshape(12, FRAMES, 4, HOP).contiguous().realize()
        # overlap-add: frames start a quarter apart, so add the four quarters, each shifted by one hop more
        total = None
        for q in range(4):
            part = frames[:, :, q].reshape(12, FRAMES * HOP).pad(((0, 0), (q * HOP, (3 - q) * HOP)))
            total = part if total is None else total + part
        first = CENTER + PAD - 2 * HOP
        return (total[:, first:first + SEGMENT] / self.envelope).contiguous().realize()


class Model:
    """Runs the ONNX graph node by node and frees each value after its last use, to keep memory low."""

    def __init__(self, path):
        from tinygrad.frontend.onnx import OnnxRunner, to_python_const
        self.const_of = to_python_const
        self.run = OnnxRunner(path)
        self.last = {}
        for i, node in enumerate(self.run.graph_nodes):
            for name in node.inputs:
                self.last[name] = i
        self.constants = dict(self.run.graph_values)

    def __call__(self, inputs, device):
        from tinygrad import Tensor
        run, keep = self.run, set(self.run.graph_outputs)
        values = dict(self.constants)
        values.update(inputs)
        waiting = []
        for i, node in enumerate(run.graph_nodes):
            args = [self.const_of(values[n], node.op, j) for j, n in enumerate(node.inputs)]
            opts = dict(node.opts)
            if node.op == "Split" and "num_outputs" not in opts:
                opts["num_outputs"] = len(node.outputs)
            out = run._select_op(node.op, node.opset_id)(*args, **opts)
            out = out if isinstance(out, tuple) else (out,)
            values.update(zip(node.outputs, out))
            waiting += [t for t in out if isinstance(t, Tensor)]
            if len(waiting) >= 8:
                for t in waiting:
                    t.realize()
                waiting = []
            for name in node.inputs:
                if self.last[name] == i and name not in keep and name not in self.constants:
                    values.pop(name, None)
            args = out = None
            if i % 64 == 63:
                device.synchronize()
                check()
        return {name: values[name].realize() for name in run.graph_outputs}


class Pool:
    """An autorelease pool around the Metal objects of one segment."""

    def __enter__(self):
        import tinygrad.runtime.ops_metal as metal
        self.lib = metal.libobjc
        self.lib.objc_autoreleasePoolPush.restype = ctypes.c_void_p
        self.lib.objc_autoreleasePoolPop.argtypes = [ctypes.c_void_p]
        self.pool = self.lib.objc_autoreleasePoolPush()

    def __exit__(self, *_):
        self.lib.objc_autoreleasePoolPop(self.pool)


def split(model_path, mix_path, out_dir):
    """mix_path: interleaved stereo float32 at 44.1 kHz. Writes each stem the same way, before any gain."""
    started = time.time()
    status({"phase": "prepare", "percent": 0})
    from tinygrad import Tensor, Device
    device = Device[Device.DEFAULT]
    if Device.DEFAULT != "METAL":
        raise RuntimeError("the graphics processor is not available")
    model = Model(model_path)
    data = array.array("f")
    with open(mix_path, "rb") as f:
        data.frombytes(f.read())
    left, right = data[0::2], data[1::2]
    del data
    total = len(left)
    if not total:
        raise RuntimeError("the file has no audio")
    chunks = 1 if total <= SEGMENT else 1 + (total - SEGMENT + STRIDE - 1) // STRIDE
    log(f"{total / RATE:.1f} s of audio, {chunks} segment(s)")

    spectrogram = Spectrogram()
    window = tensor(array.array("f", (min(min(i + 1, SEGMENT - i) / (OVERLAP + 1), 1.0) for i in range(SEGMENT))), SEGMENT)
    summed = Tensor.zeros(12, SEGMENT).contiguous().realize()
    weight = Tensor.zeros(SEGMENT).contiguous().realize()
    files = [open(os.path.join(out_dir, name + ".f32"), "wb") for name in NAMES]
    energy = [0.0] * 6
    peak = 0.0
    for chunk in range(chunks):
        check()
        at = time.time()
        start = chunk * STRIDE
        length = min(SEGMENT, total - start)
        last = chunk + 1 == chunks
        with Pool():
            channels = []
            for side in (left, right):
                part = side[start:start + length]
                part.frombytes(bytes(4 * (SEGMENT - length)))
                channels.append(part)
            mix = tensor(channels[0] + channels[1], 1, 2, SEGMENT)
            out = model({"mix": mix, "mag": spectrogram.magnitude(channels)}, device)
            wave = out["wave"].reshape(12, SEGMENT) + spectrogram.inverse(out["spec"])
            used = Tensor.ones(length).pad(((0, SEGMENT - length),))
            summed = (summed + wave * window * used).contiguous().realize()
            weight = (weight + window * used).contiguous().realize()
            done = length if last else STRIDE
            finished = (summed[:, :done] / weight[:done]).contiguous().realize()
            peak = max(peak, finished.abs().max().item())
            for source, f in enumerate(files):
                stem = finished[2 * source:2 * source + 2].T.reshape(-1)
                f.write(raw(stem))
                energy[source] += stem.square().sum().item()
            if not last:
                summed = summed[:, STRIDE:].pad(((0, 0), (0, STRIDE))).contiguous().realize()
                weight = weight[STRIDE:].pad(((0, STRIDE),)).contiguous().realize()
            device.synchronize()
            out = wave = finished = mix = None
        log(f"segment {chunk + 1}/{chunks}: {time.time() - at:.1f} s")
        status({"phase": "split", "percent": round(100 * (chunk + 1) / chunks)})
    for f in files:
        f.close()
    gain = 0.99 / peak if peak > 0.99 else 1.0   # the same for all, so none clips and they still add up
    stems = [{"name": name, "levelDb": 10 * math.log10(max(value * gain * gain / (2 * total), 1e-12))} for name, value in zip(NAMES, energy)]
    log(f"split in {time.time() - started:.1f} s")
    return {"device": "metal", "frames": total, "gain": gain, "stems": stems}


def check_model(path):
    """The inputs and outputs a model file needs (separator/src/engine.rs); a dimension it leaves open is accepted."""
    from tinygrad.frontend.onnx import OnnxRunner
    run = OnnxRunner(path)
    for name, shape in (("mix", (1, 2, SEGMENT)), ("mag", (1, 4, BINS, FRAMES))):
        spec = run.graph_inputs.get(name)
        if spec is None or len(spec.shape) != len(shape) or any(isinstance(d, int) and d >= 0 and d != want for d, want in zip(spec.shape, shape)):
            raise ValueError(f"the input {name} does not fit")
    for name in ("spec", "wave"):
        if name not in run.graph_outputs:
            raise ValueError(f"there is no output {name}")


if __name__ == "__main__" and PARAMS.get("check"):
    try:
        check_model(PARAMS["check"])
        status({"ok": True})
    except BaseException as e:
        status({"ok": False, "error": str(e) or type(e).__name__})
elif __name__ == "__main__":
    try:
        status({"done": True, "outcome": split(PARAMS["model"], PARAMS["mix"], PARAMS["out"])})
    except Cancelled:
        status({"done": True, "error": "cancelled"})
    except BaseException as e:
        log(traceback.format_exc())
        status({"done": True, "error": str(e) or type(e).__name__})
