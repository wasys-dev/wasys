// SPDX-License-Identifier: MIT
// Copyright (C) 2026 Pooya Parsa <pooya@pi0.io>
// Linux evdev constants and DOM-to-Linux input key/button mapping, from unkernel's js/core/input.ts.

export const EV_SYN = 0;
export const EV_KEY = 1;
export const EV_REL = 2;
export const EV_ABS = 3;
export const SYN_REPORT = 0;
export const REL_X = 0;
export const REL_Y = 1;
export const REL_WHEEL = 8;
export const ABS_X = 0;
export const ABS_Y = 1;
/** The tablet's ABS_X/ABS_Y range is 0..ABS_MAX. */
export const ABS_MAX = 32767;
export const BTN_LEFT = 0x110;
export const BTN_RIGHT = 0x111;
export const BTN_MIDDLE = 0x112;
/** kwinput device numbers (the bits of the open mask). */
export const INPUT_KEYBOARD = 0;
export const INPUT_MOUSE = 1;
export const INPUT_TABLET = 2;

/**
 * Linux key codes by DOM KeyboardEvent.code (the physical key, independent
 * of the layout), for a US-layout PC keyboard and the usual extra keys.
 */
export const DOM_CODE_TO_LINUX: Readonly<Record<string, number>> = (() => {
	const m: Record<string, number> = {
		Escape: 1, Minus: 12, Equal: 13, Backspace: 14, Tab: 15,
		BracketLeft: 26, BracketRight: 27, Enter: 28, ControlLeft: 29,
		Semicolon: 39, Quote: 40, Backquote: 41, ShiftLeft: 42, Backslash: 43,
		Comma: 51, Period: 52, Slash: 53, ShiftRight: 54, NumpadMultiply: 55,
		AltLeft: 56, Space: 57, CapsLock: 58, NumLock: 69, ScrollLock: 70,
		Numpad7: 71, Numpad8: 72, Numpad9: 73, NumpadSubtract: 74,
		Numpad4: 75, Numpad5: 76, Numpad6: 77, NumpadAdd: 78,
		Numpad1: 79, Numpad2: 80, Numpad3: 81, Numpad0: 82, NumpadDecimal: 83,
		IntlBackslash: 86, F11: 87, F12: 88, IntlRo: 89, NumpadEnter: 96,
		ControlRight: 97, NumpadDivide: 98, PrintScreen: 99, AltRight: 100,
		Home: 102, ArrowUp: 103, PageUp: 104, ArrowLeft: 105, ArrowRight: 106,
		End: 107, ArrowDown: 108, PageDown: 109, Insert: 110, Delete: 111,
		AudioVolumeMute: 113, AudioVolumeDown: 114, AudioVolumeUp: 115,
		Power: 116, NumpadEqual: 117, Pause: 119, NumpadComma: 121,
		IntlYen: 124, MetaLeft: 125, MetaRight: 126, ContextMenu: 127,
	};
	"1234567890".split("").forEach((d, i) => (m[`Digit${d}`] = 2 + i));
	const rows: Array<[string, number]> = [["QWERTYUIOP", 16], ["ASDFGHJKL", 30], ["ZXCVBNM", 44]];
	for (const [keys, base] of rows) keys.split("").forEach((k, i) => (m[`Key${k}`] = base + i));
	for (let i = 1; i <= 10; i++) m[`F${i}`] = 58 + i;
	for (let i = 13; i <= 24; i++) m[`F${i}`] = 170 + i;
	return Object.freeze(m);
})();

/** The Linux key code of a DOM KeyboardEvent.code, or undefined. */
export function domCodeToLinux(code: string): number | undefined {
	return DOM_CODE_TO_LINUX[code];
}

/** The evdev button of a DOM MouseEvent.button (0 left, 1 middle, 2 right), or undefined. */
export function domButtonToLinux(button: number): number | undefined {
	return button === 0 ? BTN_LEFT : button === 1 ? BTN_MIDDLE : button === 2 ? BTN_RIGHT : undefined;
}
