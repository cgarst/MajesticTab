# The MajesticTab server (README.md beside this file). Build from the repository root; compose.yml beside this file does that.
# FFmpeg is Debian's package, installed when you build: no image is published.
# GPU=rocm builds the image that splits on an AMD card through ROCm instead (compose.rocm.yml, compose.rocm-linux.yml), on Ubuntu with AMD's
# packages. Every stage it does not need is skipped.

ARG GPU=none

# The .mpak code as the page's WebAssembly module (src/mpak/pack.wasm), built from the Rust with Node from the frontend's image
FROM rust:1.99-trixie AS pack-wasm
COPY --from=node:24-trixie-slim /usr/local/bin/node /usr/local/bin/node
WORKDIR /repo
COPY build/tauri/library-read build/tauri/library-read
COPY build/tauri/build-pack-wasm.mjs build/tauri/
RUN mkdir -p src/mpak && node build/tauri/build-pack-wasm.mjs

FROM node:24-trixie-slim AS frontend
WORKDIR /repo/build/tauri
COPY build/tauri/package.json build/tauri/package-lock.json ./
COPY build/tauri/stubs stubs
RUN npm ci
COPY LICENSE /repo/LICENSE
COPY src /repo/src
COPY build/channels.mjs /repo/build/channels.mjs
COPY build/tauri/prepare-tauri-frontend.mjs build/tauri/build-scanic.mjs ./
COPY build/tauri/src-tauri/tauri.conf.json src-tauri/tauri.conf.json
COPY --from=pack-wasm /repo/src/mpak/pack.wasm /repo/src/mpak/pack.wasm
COPY build/tauri/build-pack-wasm.mjs ./
ENV MAJESTICTAB_CHANNEL=stable MAJESTICTAB_PACK_WASM_PREBUILT=1
RUN node prepare-tauri-frontend.mjs

FROM rust:1.99-trixie AS rust-none
# Built on the older Debian, so that it starts on the Ubuntu the ROCm image runs on
FROM rust:1.99-bookworm AS rust-rocm
ENV MT_FEATURES=rocm

FROM rust-${GPU} AS server
WORKDIR /repo/build/tauri
COPY build/tauri/server server
COPY build/tauri/library-read library-read
COPY build/tauri/src-tauri/web-core src-tauri/web-core
COPY build/tauri/src-tauri/separator src-tauri/separator
COPY build/tauri/src-tauri/rust-cast src-tauri/rust-cast
RUN cd server && cargo build --release --locked --features "$MT_FEATURES"
# The graphics library the x86_64 build is linked to, which the server does not start without
RUN mkdir /libraries && { [ "$(uname -m)" != x86_64 ] || [ -n "$MT_FEATURES" ] || cp -L target/release/libwebgpu_dawn.so /libraries/; }

# ONNX Runtime with MIGraphX, as AMD builds it: the libraries out of their Python package
FROM debian:trixie-slim AS onnxruntime-rocm
RUN apt-get update && apt-get install -y --no-install-recommends unzip && rm -rf /var/lib/apt/lists/*
ADD --checksum=sha256:ee8edeb2ba6a8d99b3043b23e812423e6f10333b508e003fc77b0feda197449f \
    https://repo.radeon.com/rocm/manylinux/rocm-rel-7.2.4/onnxruntime_migraphx-1.23.2-cp312-cp312-manylinux_2_27_x86_64.manylinux_2_28_x86_64.whl /tmp/onnxruntime.whl
RUN unzip -q -j /tmp/onnxruntime.whl 'onnxruntime/capi/libonnxruntime*' -d /onnxruntime

# AMD's ROCm, and librocdxg, through which it reaches a card under WSL2
FROM ubuntu:24.04 AS runtime-rocm
ADD https://repo.radeon.com/rocm/rocm.gpg.key /etc/apt/keyrings/rocm.asc
ADD --checksum=sha256:28ded1254811192ebace1f76c0227580184af7b27ab2475fb9728295a702d541 \
    https://github.com/ROCm/librocdxg/releases/download/v1.2.2/rocdxg-roct_1.2.2_amd64.deb /tmp/rocdxg.deb
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates \
    && chmod 644 /etc/apt/keyrings/rocm.asc \
    && for repo in rocm/apt/7.2.4 amdgpu/30.30.4/ubuntu; do \
        echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/rocm.asc] https://repo.radeon.com/$repo noble main"; \
    done > /etc/apt/sources.list.d/rocm.list \
    && printf 'Package: *\nPin: release o=repo.radeon.com\nPin-Priority: 600\n' > /etc/apt/preferences.d/rocm \
    && apt-get update && apt-get install -y --no-install-recommends ffmpeg migraphx half /tmp/rocdxg.deb \
    && rm -rf /var/lib/apt/lists/* /tmp/rocdxg.deb \
    && install -d -o 1000 -g 1000 /config /library
COPY --from=onnxruntime-rocm /onnxruntime/ /usr/local/lib/onnxruntime/
# AMD_SERIALIZE_KERNEL: without it, under WSL2, MIGraphX hands back a segment's results before the card has made them,
# and the stems are wrong (ROCm 7.2.4). Do not remove it without comparing stems with the processor's.
ENV ORT_DYLIB_PATH=/usr/local/lib/onnxruntime/libonnxruntime.so.1.23.2 \
    LD_LIBRARY_PATH=/usr/lib/wsl/lib:/opt/rocm/lib \
    HSA_ENABLE_DXG_DETECTION=1 \
    AMD_SERIALIZE_KERNEL=3 \
    ORT_MIGRAPHX_MODEL_CACHE_PATH=/config/migraphx-7.2.4

FROM debian:trixie-slim AS runtime-none
# On x86_64, the Vulkan loader and Mesa's drivers, to split on a graphics card. Mesa's driver that draws on the processor
# is removed, so the model is never run on it
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && if [ "$(uname -m)" = x86_64 ]; then apt-get install -y --no-install-recommends libvulkan1 mesa-vulkan-drivers \
        && rm -f /usr/share/vulkan/icd.d/lvp_icd*; fi && rm -rf /var/lib/apt/lists/* \
    && install -d -o 1000 -g 1000 /config /library

FROM runtime-${GPU}
COPY --from=server /repo/build/tauri/target/release/majestictab-server /usr/local/libexec/
COPY --chmod=755 build/tauri/server/majestictab-server.sh /usr/local/bin/majestictab-server
COPY --from=server /libraries/ /usr/local/lib/
RUN ldconfig
COPY --from=frontend /repo/build/tauri/frontend-dist /app/web
USER 1000:1000
VOLUME ["/config"]
# 47815: the video a TV fetches while a cast runs (MT_CAST)
EXPOSE 47814 47815
HEALTHCHECK --interval=30s --timeout=10s --start-period=20s CMD ["majestictab-server", "health"]
ENTRYPOINT ["majestictab-server"]
