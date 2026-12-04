// audioSync/slots.js
// The three parts a song's recordings play under, and how a recording's role (Music Pack SPEC section 7) maps to them.
// 'original' is Full band in the interface; 'backing' and 'solo' carry the role's own name. No imports, no DOM.

export const SLOTS = Object.freeze(['original', 'backing', 'solo']);
export const SLOT_NAME = Object.freeze({ original: 'Full band', backing: 'Backing', solo: 'Solo' });

export const isSlot = (slot) => SLOTS.includes(slot);
export const otherSlots = (slot) => SLOTS.filter((s) => s !== slot);

/** The part a recording's role lists it under: backing and solo have their own, every other role (and none) is Full band. */
export const partOfRole = (role) => (role === 'backing' || role === 'solo' ? role : 'original');

/** The role a recording has once it is moved to a part: a move changes the role only as far as listing it there needs. */
export const roleForPart = (role, part) => (part === 'backing' || part === 'solo' ? part : (!role || partOfRole(role) !== 'original' ? 'alternate' : role));
