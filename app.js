import {PROFILE, TARGETS, ViaSession, isKM16} from './via.js';
import {GROUPS, MODS, actionName, capture, decode, describeParts, encode, formatHex, modifierName} from './keycodes.js';

const q = (id) => document.getElementById(id);
const hostIsMac = /Mac/i.test(navigator.userAgentData?.platform || navigator.platform);
const displayModeStorageKey = 'km16.display-mode';
let displayMode = hostIsMac ? 'mac' : 'windows';
try {
  const saved = localStorage.getItem(displayModeStorageKey);
  if (saved === 'mac' || saved === 'windows') displayMode = saved;
} catch {
  // The browser platform remains the default when storage is unavailable.
}
const macDisplay = () => displayMode === 'mac';
const keyParts = (value) => describeParts(value, macDisplay());
const appleSymbols = new Map([
  ['Ctrl', '⌃'], ['Shift', '⇧'], ['Option', '⌥'], ['Cmd', '⌘'],
]);
const groupById = new Map(GROUPS.map((group) => [group.id, group]));
const numpadNames = new Map(groupById.get('numpad').entries.map(({name, code}) => [code, name]));
const numpadEventKeys = {
  NumpadDivide: '/', NumpadMultiply: '*', NumpadSubtract: '-', NumpadAdd: '+',
  NumpadEnter: 'Enter', NumpadDecimal: '.', NumpadEqual: '=',
};
const indexById = new Map(TARGETS.map((target, index) => [target.id, index]));
const baseNote = '只有点击「应用到键盘」才会更改设备。';
const demoNote = '示例只在此页面内试配，不会访问或更改真实键盘。';
const lightStorageKey = 'km16.layer-lights';
const lightOptions = new Map(Object.entries({
  red: '红色', yellow: '黄色', green: '绿色', cyan: '青蓝色',
  blue: '蓝色', purple: '粉紫色', white: '白色', off: '不亮', unknown: '未记录',
}));
// The owner inspected all six layers on this unit. The manual also documents layer 1.
const observedLight = ['red', 'green', 'blue', 'yellow', 'purple', 'cyan'];
const lightMarks = {};
try {
  const storedMarks = JSON.parse(localStorage.getItem(lightStorageKey));
  for (let layer = 0; layer < PROFILE.layers; layer++) {
    const color = storedMarks?.[layer];
    if (lightOptions.has(color)) lightMarks[layer] = color;
  }
} catch {
  // Keep the editor usable when browser storage is unavailable.
}
const layerFromURL = /^#layer=(\d+)$/.exec(location.hash);
const initialLayer = Number(layerFromURL?.[1] ?? 0);
const demoValues = [
  0x29, 0x0a16, 0x00, 0x5221, 0x3a, 0x3b, 0x3c, 0x3d,
  0x50, 0x51, 0x52, 0x4f, 0x7700, 0x7701, 0x58, 0x28,
  0xa8, 0xaa, 0xa9, 0xae, 0xac, 0xab, 0x00, 0x4b, 0x4e,
];
const state = {
  layout: null, mode: 'offline', layer: initialLayer < PROFILE.layers ? initialLayer : 0,
  target: null, draft: null, category: 'basic',
  busy: '', recording: false, testing: false, notice: baseNote, tone: '', connection: null, job: 0,
};
const matrix = {
  session: null, timer: null, inFlight: null, held: new Set(), cells: new Map(),
  sawPress: false, problem: '',
};
const matrixInterval = 20;
const browserModifiers = [
  {flag: 'ctrlKey', key: 'Control'},
  {flag: 'shiftKey', key: 'Shift'},
  {flag: 'altKey', key: 'Alt'},
  {flag: 'metaKey', key: 'Meta'},
].map((modifier, index) => ({...modifier, names: MODS[index], active: false, sides: new Set()}));
const virtualCaps = new Map();
const browserHeld = new Map();
let browserRecent = new Set();
const targetButtons = new Map();
const layerButtons = [];
const layerMarkers = [];
const modButtons = [];
const categoryButtons = [];
let shownPalette;
let paletteButtons = [];

function button(className, text, action) {
  const node = document.createElement('button');
  node.type = 'button';
  node.className = className;
  if (text) node.textContent = text;
  node.addEventListener('click', action);
  return node;
}
function child(node, tag, className, text) {
  const part = document.createElement(tag);
  if (className) part.className = className;
  if (text) part.textContent = text;
  node.append(part);
  return part;
}
function renderKeyLabel(node, parts, prefix = '') {
  const symbols = macDisplay() ? parts.map((part) => appleSymbols.get(part.replace(/^[左右] /, ''))) : [];
  if (!symbols.some(Boolean)) {
    node.textContent = prefix + parts.join(' + ');
    return;
  }
  node.textContent = prefix;
  const sequence = child(node, 'span', 'key-sequence');
  parts.forEach((part, index) => {
    const group = child(sequence, 'span', 'key-part');
    if (index) child(group, 'span', 'key-separator', ' + ');
    const cap = child(group, 'span', 'key-token');
    if (symbols[index]) {
      const symbol = child(cap, 'span', 'key-symbol');
      symbol.dataset.symbol = symbols[index];
      symbol.setAttribute('aria-hidden', 'true');
    }
    child(cap, 'span', 'key-token-text', part);
  });
}
function pressed(node, selected) {
  node.setAttribute('aria-pressed', String(Boolean(selected)));
}
function message(text, tone = '', keycode = null) {
  state.notice = text;
  state.tone = tone;
  state.noticeKeycode = keycode;
}
function selectDisplayMode(mode) {
  displayMode = mode;
  try { localStorage.setItem(displayModeStorageKey, mode); } catch {}
  refreshVirtualModifiers();
  render();
}
function resetMessage() { message(state.mode === 'demo' ? demoNote : baseNote); }
function selection() {
  if (state.target) {
    const index = indexById.get(state.target);
    return {index, target: TARGETS[index], value: state.layout[state.layer][index]};
  }
  return null;
}
function loadDraft() {
  state.recording = false;
  const current = selection();
  state.draft = current ? decode(current.value) : null;
  state.category = state.draft?.item.group || 'basic';
}
function changeSelection(layer, id) {
  if (state.busy || !state.layout || (layer === state.layer && id === state.target)) return;
  const old = selection();
  const hasDraft = state.draft && (state.draft.mods || state.draft.item);
  const pendingDraft = hasDraft && encode(state.draft) !== old?.value;
  if (layer !== state.layer) history.replaceState(null, '', '#layer=' + layer);
  state.layer = layer;
  state.target = id;
  loadDraft();
  resetMessage();
  if (pendingDraft) message('已切换选择，上一项未应用的修改没有写入。');
  render();
}
function pick(item) {
  state.recording = false;
  state.draft = {
    item,
    mods: item.canChord ? state.draft?.mods || 0 : 0,
    right: item.canChord && !!state.draft?.right,
  };
  resetMessage();
  render();
}
function isRotationOnlyBlocked(item, current) {
  return current?.target.encoder && item.value >= 0x5220 && item.value <= 0x5225;
}

function lightFor(layer) {
  const manual = lightMarks[layer];
  const color = manual ?? observedLight[layer] ?? 'unknown';
  return {color, observed: color === observedLight[layer]};
}

function displayLayerMarker(layer) {
  const {control, dot, label} = layerMarkers[layer];
  const {color, observed} = lightFor(layer);
  const name = lightOptions.get(color);
  const source = observed ?
    (layer === 1 ? '（用户真机目视核实，MMD 说明书有同样记录）' : '（用户真机目视核实）') : '';
  dot.dataset.color = color;
  label.textContent = name;
  control.title = name + source + ' · 点击标记';
  control.setAttribute('aria-label', '第 ' + layer + ' 层指示灯：' + name + source + '，编辑灯色');
}

function editLayerLight(layer) {
  const dialog = q('layer-light-dialog');
  const choices = q('layer-light-choices');
  const error = q('layer-light-error');
  const {color: currentColor} = lightFor(layer);
  q('layer-light-title').textContent = '层 ' + layer + ' 的指示灯';
  choices.replaceChildren();
  error.hidden = true;

  function save(color) {
    const next = {...lightMarks};
    if (color === observedLight[layer]) delete next[layer];
    else next[layer] = color;
    try {
      localStorage.setItem(lightStorageKey, JSON.stringify(next));
    } catch {
      error.textContent = '浏览器无法保存灯色。请检查此页面的本地存储权限后重试。';
      error.hidden = false;
      return;
    }
    if (next[layer] === undefined) delete lightMarks[layer];
    else lightMarks[layer] = next[layer];
    displayLayerMarker(layer);
    dialog.close();
  }

  for (const [color, label] of lightOptions) {
    const option = button('choice light-choice', '', () => save(color));
    const dot = child(option, 'span', 'light-dot');
    dot.dataset.color = color;
    dot.setAttribute('aria-hidden', 'true');
    option.append(label);
    pressed(option, color === currentColor);
    choices.append(option);
  }
  dialog.showModal();
}

function buildTester() {
  for (const target of TARGETS) {
    if (target.encoder) continue;
    const knob = target.address[0] === 4;
    const label = knob ? target.name : target.name.slice(-2);
    const cell = child(q(knob ? 'matrix-knobs' : 'matrix-keys'), 'div',
      knob ? 'knob-action' : 'keycap', label);
    cell.dataset.testPosition = target.id;
    cell.setAttribute('role', 'img');
    cell.setAttribute('aria-label', target.name);
    matrix.cells.set(target.id, cell);
  }
  buildVirtualKeyboard();
}

function buildVirtualKeyboard() {
  const letters = (row) => Array.from(row, (label) => ['Key' + label, label]);
  const keys = [
    [['Escape', 'Esc'], ...Array.from({length: 12}, (_, i) => ['F' + (i + 1), 'F' + (i + 1)])],
    [['Backquote', String.fromCharCode(96)], ...Array.from('1234567890', (n) => ['Digit' + n, n]),
      ['Minus', '-'], ['Equal', '='], ['Backspace', hostIsMac ? 'Delete' : 'Bksp', 2]],
    [['Tab', 'Tab', 1.5], ...letters('QWERTYUIOP'), ['BracketLeft', '['], ['BracketRight', ']'],
      ['Backslash', String.fromCharCode(92), 1.5]],
    [['CapsLock', 'Caps', 1.8], ...letters('ASDFGHJKL'), ['Semicolon', ';'], ['Quote', "'"], ['Enter', 'Enter', 2.2]],
    [['ShiftLeft', 'Shift', 2.25], ...letters('ZXCVBNM'), ['Comma', ','], ['Period', '.'],
      ['Slash', '/'], ['ShiftRight', 'Shift', 2.75]],
    [['ControlLeft', 'Ctrl', 1.4], ['AltLeft', 'Alt', 1.7],
      ['MetaLeft', 'Win', 1.5], ['Space', '空格', 6],
      ['MetaRight', 'Win', 1.5], ['AltRight', 'Alt', 1.7],
      ['ControlRight', 'Ctrl', 1.4]],
  ];
  function addCap(parent, [id, label, width]) {
    const cap = child(parent, 'kbd', 'virtual-key');
    cap.dataset.code = id;
    if (width) cap.style.flexGrow = width;
    renderKeyLabel(cap, [label]);
    virtualCaps.set(id, cap);
    return cap;
  }
  for (const row of keys) {
    const element = child(q('virtual-main'), 'div', 'virtual-row');
    row.forEach((entry) => addCap(element, entry));
  }
  const navigation = [
    ['Insert', 'Ins'], ['Home', 'Home'], ['PageUp', 'PgUp'], ['Delete', 'Del'], ['End', 'End'], ['PageDown', 'PgDn'],
    null, ['ArrowUp', '↑'], null, ['ArrowLeft', '←'], ['ArrowDown', '↓'], ['ArrowRight', '→'],
  ];
  for (const entry of navigation) {
    if (entry) addCap(q('virtual-navigation'), entry);
    else child(q('virtual-navigation'), 'span', '');
  }
  const numpad = [
    'NumLock', 'NumpadDivide', 'NumpadMultiply', 'NumpadSubtract',
    'Numpad7', 'Numpad8', 'Numpad9', 'NumpadAdd',
    'Numpad4', 'Numpad5', 'Numpad6', 'NumpadEqual',
    'Numpad1', 'Numpad2', 'Numpad3', 'NumpadEnter',
    'Numpad0', 'NumpadDecimal',
  ];
  for (const code of numpad) addCap(q('virtual-numpad'), [code, numpadNames.get(code)]);
  const unsided = q('virtual-unsided');
  child(unsided, 'span', '', '左右未确定');
  for (const {key, names} of browserModifiers) addCap(unsided, [key, modifierName(names, macDisplay())]).hidden = true;
  refreshVirtualModifiers();
}

function refreshVirtualModifiers() {
  for (const {key, names} of browserModifiers) {
    const label = modifierName(names, macDisplay());
    for (const [suffix, side] of [['Left', '左 '], ['Right', '右 '], ['', '']]) {
      const cap = virtualCaps.get(key + suffix);
      renderKeyLabel(cap, [label]);
      cap.title = side + label;
    }
  }
}

function paintVirtualKeyboard(held) {
  for (const [code, cap] of virtualCaps) {
    cap.toggleAttribute('data-held', held.has(code));
    cap.toggleAttribute('data-recent', browserRecent.has(code));
  }
  let showUnsided = false;
  for (const {key} of browserModifiers) {
    const visible = held.has(key) || browserRecent.has(key);
    virtualCaps.get(key).hidden = !visible;
    showUnsided ||= visible;
  }
  q('virtual-unsided').hidden = !showUnsided;
}

function resetVirtualKeyboard() {
  browserHeld.clear();
  browserRecent.clear();
  for (const modifier of browserModifiers) {
    modifier.active = false;
    modifier.sides.clear();
  }
  paintVirtualKeyboard(new Set());
}

function browserKeyCode(event) {
  const {code, key} = event;
  const letter = /^[a-z]$/i.test(key);
  if (letter && /^Key[A-Z]$/.test(code)) return 'Key' + key.toUpperCase();
  if (virtualCaps.has(code)) return code;
  if (letter) return 'Key' + key.toUpperCase();
  if (/^\d$/.test(key)) return (event.location === 3 ? 'Numpad' : 'Digit') + key;
  return key === ' ' ? 'Space' : key;
}

function updateVirtualKeyboard(event) {
  const down = event.type === 'keydown';
  const key = event.key;
  const wasMeta = browserModifiers.some((modifier) => modifier.key === 'Meta' && modifier.active);
  const side = event.location === 1 ? 'Left' : event.location === 2 ? 'Right' :
    /^(?:Control|Shift|Alt|Meta)(Left|Right)$/.exec(event.code)?.[1];
  const held = new Set();
  for (const modifier of browserModifiers) {
    const direct = key === modifier.key;
    modifier.active = event[modifier.flag] || (direct && down);
    if (!modifier.active) modifier.sides.clear();
    else if (direct && side) {
      if (down) modifier.sides.add(side);
      else modifier.sides.delete(side);
    }
    if (!modifier.active) continue;
    if (modifier.sides.size) {
      for (const side of modifier.sides) held.add(modifier.key + side);
    } else held.add(modifier.key);
  }

  const source = event.code && event.code !== 'Unidentified' ? event.code : key.toUpperCase();
  if (!down) browserHeld.delete(source);
  else if (!browserModifiers.some((modifier) => modifier.key === key)) {
    const code = browserKeyCode(event);
    if (virtualCaps.has(code)) browserHeld.set(source, {code, underMeta: event.metaKey});
  }
  // macOS can omit keyup for a key released with Command held.
  for (const [id, press] of browserHeld) {
    if (event.metaKey) press.underMeta = true;
    if (hostIsMac && wasMeta && !event.metaKey && press.underMeta) browserHeld.delete(id);
    else held.add(press.code);
  }
  if (down && !event.repeat && held.size) browserRecent = new Set(held);
  paintVirtualKeyboard(held);
}

function showPressed(ids) {
  const held = new Set(ids);
  const newPresses = [];
  for (const id of new Set([...matrix.held, ...held])) {
    const down = held.has(id);
    if (matrix.held.has(id) === down) continue;
    const cell = matrix.cells.get(id);
    const name = TARGETS[indexById.get(id)].name;
    cell.toggleAttribute('data-held', down);
    cell.setAttribute('aria-label', down ? name + '，已按下' : name);
    if (down) newPresses.push(name);
  }
  if (newPresses.length) {
    matrix.sawPress = true;
    q('matrix-recent').textContent = newPresses.join('、');
  }
  matrix.held = held;
}

function testerIsForeground() {
  return state.testing && !document.hidden && document.hasFocus();
}

function canReadMatrix() {
  return testerIsForeground() && matrix.session && !state.busy;
}

function syncTester() {
  const session = state.mode === 'online' ? state.connection?.session : null;
  if (matrix.session !== session) {
    matrix.session = session;
    matrix.sawPress = false;
    matrix.problem = '';
    q('matrix-recent').textContent = '—';
    showPressed([]);
  }
  const active = canReadMatrix();
  if (!active) {
    clearTimeout(matrix.timer);
    matrix.timer = null;
    if (matrix.held.size) showPressed([]);
  }
  if (active && !matrix.problem && !matrix.timer && !matrix.inFlight) {
    matrix.timer = setTimeout(pollMatrix, matrixInterval);
  }
  let label;
  if (!session) label = '连接 KM16 后可查看实体位置。';
  else if (matrix.problem) label = matrix.problem;
  else if (!active) label = '实体测试已暂停。';
  else if (matrix.sawPress) label = '正在读取实体按键。';
  else label = '等待实体按键。若没有高亮，可查看系统按键读数。';
  const status = q('matrix-status');
  if (status.textContent !== label) status.textContent = label;
}

async function pollMatrix() {
  matrix.timer = null;
  if (!canReadMatrix() || matrix.problem) return;
  const session = matrix.session;
  const read = session.readPressed();
  matrix.inFlight = read;
  try {
    const ids = await read;
    if (matrix.session !== session) return;
    if (ids === null) {
      matrix.problem = '此固件未提供可解析的实体矩阵。系统按键读数仍可用。';
      showPressed([]);
    } else if (canReadMatrix()) showPressed(ids);
  } catch {
    if (matrix.session !== session) return;
    matrix.problem = '实体矩阵读取失败。可以重新连接 KM16，或查看系统按键读数。';
    showPressed([]);
    if (!state.testing && session.needsReconnect && !state.busy) {
      message('USB 通信中断，请重新连接后再应用修改。', 'error');
      render();
    }
  } finally {
    matrix.inFlight = null;
    syncTester();
  }
}

function showSystemKey(event) {
  if (!testerIsForeground()) return;
  if (event.composedPath().some((node) => node instanceof HTMLElement &&
      (node.isContentEditable || node.matches('input, textarea, select, [role="textbox"]')))) {
    resetVirtualKeyboard();
    return;
  }
  if (event.type === 'keydown' && (event.isComposing ||
      ['Dead', 'Process', 'Unidentified'].includes(event.key) || !event.key)) return;
  updateVirtualKeyboard(event);
  if (event.type !== 'keydown' || event.repeat) return;
  const mods = browserModifiers.filter(({active}) => active);
  if (macDisplay() && mods.at(-1)?.key === 'Meta') mods.unshift(mods.pop());
  const parts = mods.map(({names}) => modifierName(names, macDisplay()));
  if (!browserModifiers.some(({key}) => event.key === key)) {
    const {code, key} = event;
    const fromNumpad = code.startsWith('Numpad') &&
      (key === code.slice('Numpad'.length) || key === numpadEventKeys[code]);
    const normal = key === ' ' ? '空格' : /^[a-z]$/i.test(key) ? key.toUpperCase() : key;
    parts.push(fromNumpad ? numpadNames.get(code) ?? normal : normal);
  }
  renderKeyLabel(q('system-key-result'), parts);
}

function build() {
  buildTester();
  for (let i = 0; i < PROFILE.layers; i++) {
    const slot = child(q('layers'), 'div', 'layer-slot');
    const node = button('layer', '层 ' + i, () => changeSelection(i, state.target));
    const control = button('layer-marker', '', () => editLayerLight(i));
    control.setAttribute('aria-haspopup', 'dialog');
    const dot = child(control, 'span', 'light-dot');
    dot.setAttribute('aria-hidden', 'true');
    const label = child(control, 'span', '');
    slot.append(node, control);
    layerButtons.push(node);
    layerMarkers.push({control, dot, label});
    displayLayerMarker(i);
  }
  function addTarget(parent, target, short, knob = false) {
    const node = button(knob ? 'knob-action' : 'keycap', '', () => changeSelection(state.layer, target.id));
    node.dataset.target = target.id;
    child(node, knob ? 'small' : 'span', knob ? '' : 'key-id', short);
    const value = child(node, 'span', 'key-value', '—');
    parent.append(node);
    targetButtons.set(target.id, {node, value});
  }
  TARGETS.slice(0, 16).forEach((target, i) => addTarget(q('keys'), target, String(i + 1).padStart(2, '0')));
  for (let i = 0; i < 3; i++) {
    const group = child(q('knobs'), 'div', 'knob');
    const h = child(group, 'h3', '');
    child(h, 'span', 'dial').setAttribute('aria-hidden', 'true');
    h.append('旋钮 ' + (i + 1));
    const actions = child(group, 'div', 'knob-actions');
    const offset = 16 + 3 * i;
    for (const [step, label] of [[1, '左转'], [0, '按下'], [2, '右转']]) {
      addTarget(actions, TARGETS[offset + step], label, true);
    }
  }
  for (const mod of MODS) {
    const node = button('mod', '', () => {
      state.recording = false;
      const mods = (state.draft?.mods || 0) ^ mod.bit;
      const priorItem = state.draft?.item;
      const item = priorItem?.canChord ? priorItem : null;
      state.draft = {item, mods, right: !!mods && !!state.draft?.right};
      if (mods && (!groupById.get(state.category).entries.some((entry) => entry.canChord))) {
        state.category = 'basic';
      }
      resetMessage();
      render();
    });
    modButtons.push({node, mod});
    q('modifiers').append(node);
  }
  for (const group of GROUPS) {
    const node = button('category', group.label, () => {
      state.recording = false;
      state.category = group.id;
      resetMessage();
      render();
    });
    categoryButtons.push({node, group});
    q('categories').append(node);
  }
}

function render() {
  const current = selection();
  const active = Boolean(current && !state.busy);
  const editable = encode(state.draft);
  const changed = Boolean(current && editable !== null && editable !== current.value);
  const busy = Boolean(state.busy);
  const live = state.mode === 'online';
  const demo = state.mode === 'demo';
  const status = q('device-status');
  status.textContent = state.busy || (live ? '已连接 · USB' : demo ? '示例模式' : '未连接');
  status.dataset.kind = busy ? 'busy' : state.mode;
  q('connect').textContent = live ? '断开连接' : '连接 KM16';
  q('connect').disabled = busy;
  q('toggle-tester').textContent = state.testing ? '返回键位设置' : '按键测试';
  q('toggle-tester').disabled = busy;
  q('toggle-tester').setAttribute('aria-expanded', String(state.testing));
  q('page-title').textContent = state.testing ? '按键测试' : '键位设置';
  q('page-subtitle').hidden = state.testing;
  q('tester-view').hidden = !state.testing;
  q('keymap-view').hidden = state.testing;
  pressed(q('display-mac'), macDisplay());
  pressed(q('display-windows'), !macDisplay());
  q('demo').textContent = demo ? '退出示例' : '体验示例';
  q('demo').hidden = live || state.testing;
  q('demo').disabled = busy;
  layerButtons.forEach((node, index) => {
    node.disabled = !state.layout || busy;
    pressed(node, index === state.layer);
  });
  for (const [index, target] of TARGETS.entries()) {
    const {node, value} = targetButtons.get(target.id);
    const parts = keyParts(state.layout?.[state.layer][index]);
    const text = parts.join(' + ');
    node.disabled = !state.layout || busy;
    pressed(node, target.id === state.target);
    node.setAttribute('aria-label', target.name + '：' + text);
    node.title = target.name + '：' + text;
    renderKeyLabel(value, parts);
  }
  q('layout-note').textContent = live ? '已从设备读取 6 层 / 150 个动作。切层只切换视图。' :
    demo ? '当前显示示例数据，不是你的键盘配置。' : 'USB 连接后显示当前键位，也可以先体验示例。';

  q('target-name').textContent = current ? '层 ' + state.layer + ' / ' + current.target.name : '尚未选择键位';
  if (current) renderKeyLabel(q('old-value'), keyParts(current.value), '当前：');
  else q('old-value').textContent = '请先连接 KM16';
  q('capture').disabled = !active;
  q('capture').textContent = state.recording ? '正在录入 · Esc 退出' : '⌨ 用键盘录入';
  pressed(q('capture'), state.recording);
  for (const {node, mod} of modButtons) {
    node.disabled = !active;
    pressed(node, state.draft?.mods & mod.bit);
    renderKeyLabel(node, [(state.draft?.right ? '右 ' : '') + modifierName(mod, macDisplay())]);
  }
  for (const {node, group} of categoryButtons) {
    node.disabled = !active;
    pressed(node, group.id === state.category);
  }

  const group = groupById.get(state.category);
  if (shownPalette !== group.id) {
    const palette = q('palette');
    palette.replaceChildren();
    palette.dataset.category = group.id;
    paletteButtons = group.entries.map((item) => {
      const node = button('choice', '', () => pick(item));
      palette.append(node);
      return {item, node};
    });
    palette.scrollTop = 0;
    shownPalette = group.id;
  }
  for (const {item, node} of paletteButtons) {
    const blocked = isRotationOnlyBlocked(item, current);
    const name = actionName(item, macDisplay());
    node.disabled = !active || blocked;
    node.title = blocked ? '按住换层只适用于按键和旋钮按下' : name;
    renderKeyLabel(node, [name]);
    pressed(node, item === state.draft?.item);
  }
  q('palette-note').textContent = group.id === 'macros' ? '只引用宏槽，不编辑内容' :
    group.id === 'layers' && current?.target.encoder ? '旋转无法持续按住' :
    state.draft?.mods && !group.entries.some((entry) => entry.canChord) ? '选择动作将清除修饰键' : '';
  const previewParts = editable !== null ? keyParts(editable) :
    state.draft?.mods ? ['请选择主键'] : keyParts(current?.value);
  renderKeyLabel(q('preview'), previewParts);
  q('preview').title = editable === null ? '' : formatHex(editable);
  q('reset').disabled = !active || !(changed || (state.draft?.mods && editable === null));
  q('apply').textContent = demo ? '应用到示例' : '应用到键盘';
  q('apply').disabled = !active || !changed || (!live && !demo) ||
    state.connection?.session?.needsReconnect || (changed && isRotationOnlyBlocked(state.draft.item, current));
  const noticeParts = state.noticeKeycode == null ? [] : keyParts(state.noticeKeycode);
  renderKeyLabel(q('notice'), noticeParts, state.notice);
  q('notice').dataset.tone = state.tone;
  syncTester();
}

function showLayout(layout, mode) {
  state.layout = layout;
  state.mode = mode;
  state.target = layout ? TARGETS[0].id : null;
  loadDraft();
}

function claimTab() {
  if (!navigator.locks) return Promise.resolve(() => {});
  return new Promise((resolve, reject) => {
    navigator.locks.request('km16-usb', {ifAvailable: true}, (lock) => {
      if (!lock) throw new Error('此工具已在另一个标签页连接 KM16。请先在那一页断开。');
      return new Promise((release) => resolve(release));
    }).catch(reject);
  });
}
async function chooseDevice() {
  const known = (await navigator.hid.getDevices()).filter(isKM16);
  if (known.length === 1) return known[0];
  const {vendorId, productId, usagePage, usage} = PROFILE;
  const chosen = await navigator.hid.requestDevice({filters: [{vendorId, productId, usagePage, usage}]});
  if (!chosen.length) return null;
  const matching = chosen.filter(isKM16);
  if (matching.length !== 1) throw new Error('没有找到唯一匹配的 KM16 USB 接口。请检查连接的设备。');
  return matching[0];
}
async function close(connection) {
  if (!connection) return;
  try {
    if (connection.session) await connection.session.close();
    else if (connection.device.opened) await connection.device.close();
  } finally {
    connection.release?.();
  }
}
async function drop() {
  state.job++;
  const connection = state.connection;
  state.connection = null;
  showLayout(null, 'offline');
  await close(connection);
}
async function connect() {
  if (state.busy) return;
  if (state.mode === 'online') {
    state.busy = '正在断开';
    render();
    try {
      await drop();
      message('已断开。重新连接时会重新读取全部键位。');
    } catch (error) {
      message('关闭 HID 接口失败：' + error.message, 'error');
    } finally {
      state.busy = '';
      render();
    }
    return;
  }
  if (!navigator.hid) {
    message('当前浏览器没有 WebHID。请用桌面版 Chrome 打开本地地址。', 'error');
    render();
    return;
  }
  const job = ++state.job;
  let connection;
  state.recording = false;
  state.busy = '等待连接';
  render();
  try {
    const device = await chooseDevice();
    if (!device) {
      message('没有选择设备。插好 KM16 后，点击「连接 KM16」并在 Chrome 窗口中选择 KM16。');
      return;
    }
    connection = {device, release: await claimTab()};
    state.connection = connection;
    await device.open();
    if (job !== state.job) return;
    connection.session = new ViaSession(device);
    state.busy = '正在读取';
    render();
    const layout = await connection.session.readAll();
    if (job !== state.job) return;
    showLayout(layout, 'online');
    message('已读取 KM16。选中一个键位即可开始配置。', 'success');
  } catch (error) {
    if (job === state.job) {
      state.connection = null;
      message('连接失败：' + error.message + ' 请关闭其他配置工具后重试。', 'error');
    }
  } finally {
    if (connection && (job !== state.job || state.connection !== connection)) {
      await close(connection).catch(() => {});
    }
    if (job === state.job) {
      state.busy = '';
      render();
    }
  }
}

async function apply() {
  const current = selection();
  const value = encode(state.draft);
  if (!current || state.testing || state.busy || value === null || value === current.value ||
      isRotationOnlyBlocked(state.draft.item, current)) return;
  state.recording = false;
  if (state.mode === 'demo') {
    state.layout[state.layer][current.index] = value;
    message('已应用到示例；真实设备未更改。', 'success');
    render();
    return;
  }
  if (state.mode !== 'online' || !state.connection) return;
  const layer = state.layer;
  const job = state.job;
  state.busy = '正在写入';
  message('正在写入选中的动作并回读确认…');
  render();
  try {
    // A test read that was already sent finishes before the editor starts its write sequence.
    await matrix.inFlight?.catch(() => {});
    if (job !== state.job) return;
    if (state.connection.session.needsReconnect) {
      message('USB 通信中断，请重新连接后再应用修改。', 'error');
      return;
    }
    const actual = await state.connection.session.apply(layer, current.target.id, value, current.value);
    if (job !== state.job) return;
    state.layout[layer][current.index] = actual;
    message('已写入并回读确认：', 'success', actual);
  } catch (error) {
    if (job !== state.job) return;
    await drop().catch(() => {});
    message(error.message + (error.message.includes('重新连接') ? '' : ' 请重新连接后再试。'), 'error');
    state.busy = '';
    render();
  } finally {
    if (job === state.job) {
      state.busy = '';
      render();
    }
  }
}

q('connect').addEventListener('click', connect);
q('display-mac').addEventListener('click', () => selectDisplayMode('mac'));
q('display-windows').addEventListener('click', () => selectDisplayMode('windows'));
q('toggle-tester').addEventListener('click', () => {
  if (state.busy) return;
  state.testing = !state.testing;
  state.recording = false;
  resetVirtualKeyboard();
  if (state.testing) {
    q('matrix-recent').textContent = '—';
    q('system-key-result').textContent = '—';
  } else if (state.connection?.session?.needsReconnect) {
    message('USB 通信中断，请重新连接后再应用修改。', 'error');
  }
  render();
  if (state.testing) q('page-title').focus({preventScroll: true});
});
window.addEventListener('keydown', showSystemKey, {capture: true});
window.addEventListener('keyup', showSystemKey, {capture: true});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) resetVirtualKeyboard();
  syncTester();
});
window.addEventListener('focus', syncTester);
window.addEventListener('blur', () => {
  resetVirtualKeyboard();
  syncTester();
});
q('layer-light-close').addEventListener('click', () => q('layer-light-dialog').close());
q('demo').addEventListener('click', () => {
  if (state.busy || state.mode === 'online') return;
  if (state.mode === 'demo') showLayout(null, 'offline');
  else showLayout(Array.from({length: PROFILE.layers}, (_, i) =>
    i ? demoValues.map((_, index) => index === 3 ? 0x5200 : 1) : demoValues.slice()), 'demo');
  resetMessage();
  render();
});
q('apply').addEventListener('click', apply);
q('reset').addEventListener('click', () => { loadDraft(); resetMessage(); render(); });
q('capture').addEventListener('click', () => {
  state.recording = !state.recording;
  if (state.recording) message('在当前页面按下想要的快捷键。系统拦截的组合可用上方按钮点选。');
  else resetMessage();
  render();
});
q('capture').addEventListener('blur', () => {
  if (state.recording) { state.recording = false; resetMessage(); render(); }
});
window.addEventListener('keydown', (event) => {
  if (!state.recording) return;
  if (event.code === 'Tab' && !event.ctrlKey && !event.altKey && !event.metaKey) return;
  if (event.code === 'Escape' && !event.ctrlKey && !event.shiftKey && !event.altKey && !event.metaKey) {
    event.preventDefault();
    state.recording = false;
    resetMessage();
    render();
    return;
  }
  if (event.isComposing) return;
  event.preventDefault();
  event.stopPropagation();
  const draft = capture(event);
  if (!draft) {
    if (!/^(Control|Shift|Alt|Meta)(Left|Right)$/.test(event.code)) {
      message('这个组合未能录入，可以点选修饰键和主键。');
      render();
    }
    return;
  }
  state.draft = draft;
  state.category = draft.item.group;
  state.recording = false;
  message('已录入预览，还没有应用。');
  render();
}, {capture: true});
navigator.hid?.addEventListener('disconnect', async ({device}) => {
  if (state.connection?.device !== device) return;
  const writing = state.busy === '正在写入';
  state.busy = '正在断开';
  const closing = drop();
  message(writing ? '写入过程中 USB 已拔出，结果未确认。重新连接后请查看实际键位。' :
    'KM16 已断开。插回 USB 后请重新连接并读取。', 'error');
  render();
  await closing.catch(() => {});
  state.busy = '';
  render();
});
build();
render();
