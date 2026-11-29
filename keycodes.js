// Numeric values follow MMD's VIA v12 dictionary and QMK v12 encoding.
const groups = [];
function group(id, label, rows, chord = false) {
  const entries = rows.map(([value, name, code, canChord = chord]) =>
    Object.freeze({value, name, code, canChord, group: id}));
  groups.push(Object.freeze({id, label, entries: Object.freeze(entries)}));
}
const letters = Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', (letter, i) => [4 + i, letter, 'Key' + letter]);
const digits = Array.from('1234567890', (digit, i) => [0x1e + i, digit, 'Digit' + digit]);
group('basic', '常用', [...letters, ...digits,
  [0x28, '回车', 'Enter'], [0x29, 'Esc', 'Escape'], [0x2a, '退格', 'Backspace'],
  [0x2b, 'Tab', 'Tab'], [0x2c, '空格', 'Space'],
  [0x2d, '-', 'Minus'], [0x2e, '=', 'Equal'], [0x2f, '[', 'BracketLeft'],
  [0x30, ']', 'BracketRight'], [0x31, String.fromCharCode(92), 'Backslash'],
  [0x33, ';', 'Semicolon'], [0x34, "'", 'Quote'], [0x35, String.fromCharCode(96), 'Backquote'],
  [0x36, ',', 'Comma'], [0x37, '.', 'Period'], [0x38, '/', 'Slash'],
], true);
group('navigation', '导航', [
  [0x50, '←', 'ArrowLeft'], [0x52, '↑', 'ArrowUp'], [0x51, '↓', 'ArrowDown'],
  [0x4f, '→', 'ArrowRight'], [0x4a, 'Home', 'Home'], [0x4d, 'End', 'End'],
  [0x4b, 'Page Up', 'PageUp'], [0x4e, 'Page Down', 'PageDown'],
  [0x49, 'Insert', 'Insert'], [0x4c, 'Delete', 'Delete'],
], true);
group('function', '功能', [
  ...Array.from({length: 24}, (_, i) => [i < 12 ? 0x3a + i : 0x68 + i - 12, 'F' + (i + 1), 'F' + (i + 1)]),
  [0x39, 'Caps Lock', 'CapsLock'], [0x46, 'Print Screen', 'PrintScreen'],
  [0x47, 'Scroll Lock', 'ScrollLock'], [0x48, 'Pause', 'Pause'],
], true);
group('numpad', '数字区', [
  ...Array.from('1234567890', (digit, i) => [0x59 + i, 'NUM ' + digit, 'Numpad' + digit]),
  [0x54, 'NUM /', 'NumpadDivide'], [0x55, 'NUM *', 'NumpadMultiply'],
  [0x56, 'NUM −', 'NumpadSubtract'], [0x57, 'NUM +', 'NumpadAdd'],
  [0x58, 'NUM 回车', 'NumpadEnter'], [0x63, 'NUM .', 'NumpadDecimal'],
  [0x67, 'NUM =', 'NumpadEqual'], [0x53, 'Num Lock', 'NumLock'],
], true);
group('media', '媒体', [
  [0xa8, '静音', 'AudioVolumeMute'], [0xa9, '音量 +', 'AudioVolumeUp'],
  [0xaa, '音量 −', 'AudioVolumeDown'], [0xae, '播放 / 暂停', 'MediaPlayPause'],
  [0xac, '上一曲', 'MediaTrackPrevious'], [0xab, '下一曲', 'MediaTrackNext'],
  [0xad, '停止播放', 'MediaStop'],
]);
group('layers', '层切换', [
  ...[0x5220, 0x5260, 0x5200].flatMap((type, index) =>
    Array.from({length: 6}, (_, i) => [type + i, ['按住到层 ', '开关层 ', '切换到层 '][index] + i])),
]);
group('macros', '现有宏', Array.from({length: 16}, (_, i) => [0x7700 + i, '宏 M' + i]));
group('more', '其他', [
  [0, '禁用'], [1, '透明（沿用下层）'], [0x65, '菜单键', 'ContextMenu', true],
  [0xe0, '左 Ctrl', 'ControlLeft'], [0xe1, '左 Shift', 'ShiftLeft'],
  [0xe2, '左 Option / Alt', 'AltLeft'], [0xe3, '左 Cmd / Win', 'MetaLeft'],
  [0xe4, '右 Ctrl', 'ControlRight'], [0xe5, '右 Shift', 'ShiftRight'],
  [0xe6, '右 Option / Alt', 'AltRight'], [0xe7, '右 Cmd / Win', 'MetaRight'],
]);

export const GROUPS = Object.freeze(groups);
const entries = GROUPS.flatMap((item) => item.entries);
const byValue = new Map(entries.map((item) => [item.value, item]));
const byCode = new Map(entries.filter((item) => item.code).map((item) => [item.code, item]));
export const MODS = Object.freeze([
  {bit: 1, long: 'Ctrl', mac: 'Ctrl', win: 'Ctrl'},
  {bit: 2, long: 'Shift', mac: 'Shift', win: 'Shift'},
  {bit: 4, long: 'Option / Alt', mac: 'Option', win: 'Alt'},
  {bit: 8, long: 'Cmd / Win', mac: 'Cmd', win: 'Win'},
]);
export function modifierName(modifier, mac) {
  return mac ? modifier.mac : modifier.win;
}

export function actionName(item, mac = true) {
  const offset = item.value - 0xe0;
  if (offset >= 0 && offset < 8) {
    return (offset < 4 ? '左 ' : '右 ') + modifierName(MODS[offset % 4], mac);
  }
  return item.name;
}

export const formatHex = (value) => '0x' + value.toString(16).toUpperCase().padStart(4, '0');

export function decode(value) {
  const item = byValue.get(value);
  if (item) return {item, mods: 0, right: false};
  const flags = value >>> 8;
  const base = byValue.get(value & 0xff);
  if (flags <= 31 && (flags & 15) && base?.canChord) {
    return {item: base, mods: flags & 15, right: !!(flags & 16)};
  }
  return null;
}

export function encode(draft) {
  if (!draft?.item) return null;
  if (!draft.mods) return draft.item.value;
  if (!draft.item.canChord) return null;
  return (((draft.right ? 16 : 0) | draft.mods) << 8) | draft.item.value;
}

export function describeParts(value, mac = true) {
  if (value == null) return ['—'];
  const draft = decode(value);
  if (!draft) return ['未识别 ' + formatHex(value)];
  const mods = MODS.filter(({bit}) => draft.mods & bit)
    .map((mod) => (draft.right ? '右 ' : '') + modifierName(mod, mac));
  // Put the platform's primary shortcut modifier first (e.g. Cmd + Shift + S).
  if (mac && (draft.mods & 8)) mods.unshift(mods.pop());
  return [...mods, actionName(draft.item, mac)];
}

export function describe(value, mac = true) {
  return describeParts(value, mac).join(' + ');
}

export function capture(event) {
  if (event.isComposing || event.repeat || event.getModifierState?.('AltGraph')) return null;
  const item = byCode.get(event.code);
  if (!item || (item.value >= 0xe0 && item.value <= 0xe7)) return null;
  const mods = Number(event.ctrlKey) | (Number(event.shiftKey) << 1) |
    (Number(event.altKey) << 2) | (Number(event.metaKey) << 3);
  if (mods && !item.canChord) return null;
  return {item, mods, right: false};
}
