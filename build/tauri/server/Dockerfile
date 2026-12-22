# The MajesticTab server (README.md beside this file). Build from the repository root; compose.yml beside this file does that.
# FFmpeg is Debian's package, installed when you build: no image is published.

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
ENV MAJESTICTAB_CHANNEL=stable
RUN node prepare-tauri-frontend.mjs

FROM rust:1.99-trixie AS server
WORKDIR /repo/build/tauri
COPY build/tauri/server server
COPY build/tauri/library-read library-read
COPY build/tauri/src-tauri/web-core src-tauri/web-core
COPY build/tauri/src-tauri/separator src-tauri/separator
COPY build/tauri/src-tauri/rust-cast src-tauri/rust-cast
RUN cd server && cargo build --release --locked
# The graphics library the x86_64 build is linked to, which the server does not start without
RUN mkdir /libraries && { [ "$(uname -m)" != x86_64 ] || cp -L target/release/libwebgpu_dawn.so /libraries/; }

FROM debian:trixie-slim
# On x86_64, the Vulkan loader and Mesa's drivers, to split on a graphics card. Mesa's driver that draws on the processor
# is removed, so the model is never run on it
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates \
    && if [ "$(uname -m)" = x86_64 ]; then apt-get install -y --no-install-recommends libvulkan1 mesa-vulkan-drivers \
        && rm -f /usr/share/vulkan/icd.d/lvp_icd*; fi && rm -rf /var/lib/apt/lists/* \
    && install -d -o 1000 -g 1000 /config /library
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
