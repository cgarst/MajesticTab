// changedDot.js
// The dot beside a setting, inside a reader menu, that differs from Settings. The menu's button shows one too.

export const markChanged = (label, changed) => label?.classList.toggle('setting-changed', Boolean(changed));
