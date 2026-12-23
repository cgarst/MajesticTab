# MajesticTab server

Self-host MajesticTab as a web service with Docker, for example on a home server or NAS. It serves your library to web browsers, as **Remote access** in the desktop app does. A signed-in browser can read and change the library, split recordings into stems and cast a tab to a TV.

It is made for a home network or a VPN. It is not hardened for the public internet.

## Start it

You need Docker with Compose, and a copy of this repository. No ready-made image is published: the first build takes several minutes.

```bash
cd build/tauri/server
export MT_LIBRARY_FOLDER=/path/to/your/library
export MT_USER="$(id -u):$(id -g)"
export MT_PASSWORD='a long password'
export MT_HOSTNAMES='tabs.lan,192.168.1.20'
docker compose up -d --build
```

Open `http://<the server>:47814`. The server speaks plain HTTP only: for HTTPS, put it behind a reverse proxy.

## Settings

| Variable | Meaning |
|---|---|
| `MT_LIBRARY_FOLDER` | Your library folder, the same layout the apps use. Required. |
| `MT_USER` | The user and group that own the library folder. Default `1000:1000`. |
| `MT_PASSWORD`, `MT_PASSWORD_FILE` | The password to sign in with. Set one of the two, or neither. |
| `MT_ALLOW_CHANGES` | `1` lets browsers change the library. Off by default. Splitting needs it. |
| `MT_HOSTNAMES` | The names you open the server by, separated by commas. |
| `MT_CAST`, `MT_CAST_PORT` | Cast to TV, and the port a TV fetches the video from (47815). See below. |
| `MT_CAST_TVS`, `MT_CAST_ADDRESS` | Your TVs and this computer, by IP address, for casting without host networking. See below. |

`compose.yml` passes on the ones you are likely to set. Add others under `environment`.

## Sign-in

Changing the password signs every browser out. Over plain HTTP the password and your library cross the network unencrypted, so use a proxy with HTTPS where others share the network.

Without one, the server prints a pairing code to its log (`docker compose logs`). Each code signs in one browser.

```bash
docker compose exec majestictab majestictab-server devices
docker compose exec majestictab majestictab-server devices remove ID
```

## Behind a reverse proxy

Point the proxy at `http://<the server>:47814`. Then:

- Add the public name to `MT_HOSTNAMES`, and have the proxy pass the `Host` header on (nginx: `proxy_set_header Host $host;`).
- Allow requests of at least 8 MB (nginx: `client_max_body_size 8m;`).
- Have the proxy say that the visitor is on HTTPS (nginx: `proxy_set_header X-Forwarded-Proto $scheme;`).

## Split recordings into stems

Set `MT_ALLOW_CHANGES=1`, then use **Tools > Bulk separation** in a browser. The server downloads the model (about 75 MB) the first time and splits one song at a time, on a graphics card if it has one (below), else on the processor. It needs about 3 GB of free memory.

To use your own model file instead of the download ([how to get one](https://majestictab.zathu.net/guide/original-audio.html#use-your-own-separation-model)), copy it into the `config` volume:

```sh
docker compose cp htdemucs_6s_split_1.onnx majestictab:/config/models/custom.onnx
```

Delete that file to go back.

The server does not write the stems itself. A signed-in browser with the app open adds them to the library when they are ready. Until then they wait in the `config` volume, for 14 days at most.

### Split on a graphics card

On a Linux host on x86_64, the server finds an AMD or Intel card by itself. For an NVIDIA card, install the NVIDIA Container Toolkit on the host and make it Docker's default runtime, once:

```bash
sudo nvidia-ctk runtime configure --runtime=docker --set-as-default
sudo systemctl restart docker
```

ARM computers split on the processor, and so does Docker Desktop, except with an AMD card (below). If a card cannot run the model, the server uses the processor and says so in its log (`docker compose logs`).

### AMD card with Docker Desktop on Windows

Build the image with AMD's ROCm instead:

```bash
docker compose -f compose.yml -f compose.rocm.yml up -d --build
```

- You need a card that ROCm supports under WSL2, such as a Radeon RX 9070 XT, and a current AMD driver for Windows. Nothing else has to be installed.
- The image takes about 16 GB of disk space, and the first build downloads several gigabytes.
- The first split prepares the model for the card, which takes about five minutes. The result is kept in the `config` volume, so later splits start in seconds.
- Keep both `-f` files in every later `docker compose up`, or Compose goes back to the usual image.

It is tested on an RX 9070 XT only. There, an 11-minute song split in 35 seconds, against 169 seconds on a Ryzen 7 7800X3D.

### ROCm on a Linux host (not tested)

A Linux host splits on an AMD card with the usual image, through WebGPU. You can build the ROCm image there instead, which may be faster for a card that ROCm supports:

```bash
docker compose -f compose.yml -f compose.rocm-linux.yml up -d --build
```

Nobody has run this yet. Before you keep the stems, compare them with stems from the usual image: under WSL2, ROCm once wrote wrong stems without reporting an error.

## Cast to TV

On Linux, put the server on the host's network and it finds your Google Cast TVs:

```bash
docker compose -f compose.yml -f compose.cast.yml up -d --build
```

Docker Desktop (Windows and Mac) cannot find TVs, even with host networking. Name them instead, along with the address of the computer that runs Docker:

```bash
export MT_CAST_TVS='Living room=192.168.1.20,Kitchen Hub=192.168.1.21'
export MT_CAST_ADDRESS=192.168.1.2
docker compose -f compose.yml -f compose.cast-tvs.yml up -d --build
```

Keep "Hub" in the name of a Nest Hub, which needs a smaller picture. Give the TVs and the computer fixed addresses in your router. The computer's firewall must let the TV reach port 47815.

Open a Guitar Pro tab and choose **Cast to TV** in the **View** menu. The browser draws the video, so it needs HTTPS from a reverse proxy and a browser that can encode H.264 and AAC, and the row is missing where it cannot. Keep the tab open and the device awake. One cast runs at a time.

The TV cannot sign in, so it fetches the video from port 47815 over plain HTTP, under a long random address that works only while the cast runs.

## Test it

```bash
docker build -f build/tauri/server/Dockerfile -t majestictab-server .   # from the repository root
build/tauri/server/smoke-test.sh majestictab-server
```
