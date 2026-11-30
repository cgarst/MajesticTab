// conversionBusy.js
// One flag: the library conversion (Settings, Data management) is running or undoing. The manual sync screen reads it and does not start; auto sync is held by `holdSync` for the same time.
// Nothing here is saved: a page that closes ends the conversion's run, and its manifest decides what a later visit offers.
let busy = false;
export const setConversionBusy = (on) => { busy = Boolean(on); };
export const isConversionBusy = () => busy;
