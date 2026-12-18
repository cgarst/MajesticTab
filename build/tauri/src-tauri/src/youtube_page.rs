// Player page loaded by the native macOS and iOS YouTube webviews. It is served with an https
// base URL so YouTube accepts the embed (the app origin tauri://localhost triggers error 153).
pub const PLAYER_HTML: &str = r##"<!doctype html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="referrer" content="strict-origin-when-cross-origin">
    <style>
        html, body, iframe { width: 100%; height: 100%; margin: 0; border: 0; overflow: hidden; background: #000; }
    </style>
</head>
<body>
    <iframe id="player" title="YouTube player" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen></iframe>
    <script>
        const player = document.getElementById('player');
        let playerReady = false;
        let pendingMessages = [];

        window.ytLoad = (url) => {
            playerReady = false;
            pendingMessages = [];
            const embedUrl = new URL(url);
            embedUrl.searchParams.set('origin', window.location.origin);
            player.src = embedUrl.href;
        };

        // A peek shows the top slice of the player: the view is shorter than the player, which keeps its full
        // height (so its viewport is never smaller than the player needs) and sits at the top of the view.
        // Empties the player (a paused video holds an entry on the lock screen); ytLoad brings a video back.
        window.ytUnload = () => {
            playerReady = false;
            pendingMessages = [];
            player.src = 'about:blank';
        };

        window.ytFit = (fullHeight) => {
            if (fullHeight > 0) {
                player.style.cssText = 'position:absolute;left:0;top:0;width:100%;height:' + fullHeight + 'px';
            } else {
                player.style.cssText = '';
            }
        };

        // The system's Now Playing widget and the media keys talk to this page (the video's own page is a frame
        // inside it). Pass the presses to the app, which pauses and seeks the way its own buttons do.
        let mtTime = 0, mtDuration = 0;
        const ms = navigator.mediaSession;
        const press = (action, value) => {
            try { window.__TAURI__?.event.emit('youtube-media-key', { action, value }).catch(() => {}); } catch {}
        };
        if (ms) {
            const on = (name, fn) => { try { ms.setActionHandler(name, fn); } catch {} };
            on('play', () => press('play'));
            on('pause', () => press('pause'));
            on('seekbackward', (d) => press('seekBy', -(d?.seekOffset || 10)));
            on('seekforward', (d) => press('seekBy', d?.seekOffset || 10));
            on('seekto', (d) => { if (Number.isFinite(d?.seekTime)) press('seekTo', d.seekTime); });
        }
        const mtShow = (state) => {
            if (!ms) return;
            ms.playbackState = state;
            try { if (mtDuration > 0) ms.setPositionState({ duration: mtDuration, position: Math.min(mtTime, mtDuration), playbackRate: 1 }); } catch {}
        };

        window.ytCommand = (message) => {
            if (message && message.event === 'mtMeta') {
                try { if (ms) ms.metadata = new MediaMetadata({ title: message.title || 'YouTube', artist: message.artist || '' }); } catch {}
                return;
            }
            const serialized = typeof message === 'string' ? message : JSON.stringify(message);
            if (playerReady && player.contentWindow) {
                player.contentWindow.postMessage(serialized, '*');
            } else {
                pendingMessages.push(serialized);
            }
        };

        player.addEventListener('load', () => {
            playerReady = true;
            for (const message of pendingMessages.splice(0)) {
                player.contentWindow?.postMessage(message, '*');
            }
            window.ytCommand({ event: 'listening', id: 1 });
            window.ytCommand({ event: 'command', func: 'addEventListener', args: ['onStateChange'] });
        });

        window.addEventListener('message', (event) => {
            let data = event.data;
            if (typeof data === 'string') {
                try { data = JSON.parse(data); } catch { return; }
            }
            if (event.source !== player.contentWindow) return;
            if (data?.event === 'infoDelivery' || data?.event === 'initialDelivery' || data?.event === 'onStateChange') {
                const info = data.info;
                if (info && typeof info === 'object') {
                    if (typeof info.currentTime === 'number') mtTime = info.currentTime;
                    if (typeof info.duration === 'number' && info.duration > 0) mtDuration = info.duration;
                    if (typeof info.playerState === 'number') mtShow(info.playerState === 1 || info.playerState === 3 ? 'playing' : 'paused');
                } else if (data.event === 'onStateChange' && typeof info === 'number') {
                    mtShow(info === 1 || info === 3 ? 'playing' : 'paused');
                }
                window.postMessage(data, '*');
            }
        });
    </script>
</body>
</html>"##;
