/**
 * Shows that a button's work has started: disabled, with a spinner and `label` (for example "Deleting…").
 * Returns a function that puts the button back.
 */
export function busyButton(btn, label) {
    const before = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner-border spinner-border-sm me-2" aria-hidden="true"></span>';
    btn.append(label);
    return () => { btn.disabled = false; btn.innerHTML = before; };
}
