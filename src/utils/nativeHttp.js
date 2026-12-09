// nativeHttp.js
// True when running in Tauri with the HTTP plugin available (bypasses browser CORS).

export const hasNativeHttp = () => typeof window !== 'undefined' && typeof window.__TAURI__?.http?.fetch === 'function';
