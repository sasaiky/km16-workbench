export const PROFILE = Object.freeze({
  vendorId: 0x5343, productId: 0x0080, usagePage: 0xff60, usage: 0x61,
  version: 12, layers: 6, macroCount: 16, macroBytes: 3743, rows: 5, cols: 4,
});
const REPORT_SIZE = 64;
const COMMAND = {
  version: 0x01, getValue: 0x02, getKey: 0x04, setKey: 0x05, macroCount: 0x0c,
  macroBytes: 0x0d, layers: 0x11, getEncoder: 0x14, setEncoder: 0x15,
};
const SWITCH_MATRIX_STATE = 0x03;
const UNHANDLED = 0xff;
export const TARGETS = Object.freeze([
  ...Array.from({length: 16}, (_, i) => ({
    id: 'key-' + (i + 1), name: '按键 ' + String(i + 1).padStart(2, '0'),
    address: [Math.floor(i / 4), i % 4],
  })),
  ...[2, 1, 3].flatMap((col, i) => [
    {id: 'knob-' + i + '-press', name: '旋钮 ' + (i + 1) + ' · 按下', address: [4, col]},
    {id: 'knob-' + i + '-left', name: '旋钮 ' + (i + 1) + ' · 左转', address: [i, 0], encoder: true},
    {id: 'knob-' + i + '-right', name: '旋钮 ' + (i + 1) + ' · 右转', address: [i, 1], encoder: true},
  ]),
].map((item) => Object.freeze({...item, address: Object.freeze(item.address)})));
const targetsById = new Map(TARGETS.map((item, index) => [item.id, {...item, index}]));
const fromWord = (hi, lo) => (hi << 8) | lo;
const toWord = (value) => [value >>> 8, value & 255];
const hexByte = (value) => '0x' + value.toString(16).padStart(2, '0');
const reportBits = (report) => report.items.reduce(
  (bits, item) => bits + item.reportSize * item.reportCount, 0
);
function hasReport(reports) {
  return reports.some((report) => report.reportId === 0 && reportBits(report) === REPORT_SIZE * 8);
}

export function isKM16(device) {
  return device.vendorId === PROFILE.vendorId && device.productId === PROFILE.productId &&
    device.productName?.trim().toUpperCase() === 'KM16' &&
    device.collections.some((collection) => collection.usagePage === PROFILE.usagePage &&
      collection.usage === PROFILE.usage && hasReport(collection.inputReports) &&
      hasReport(collection.outputReports));
}

class Transport {
  constructor(device, timeout) {
    this.device = device;
    this.timeout = timeout;
    this.onInput = this.onInput.bind(this);
    device.addEventListener('inputreport', this.onInput);
  }

  onInput({reportId, data}) {
    const pending = this.pending;
    if (!pending) return;
    if (reportId !== 0 || data.byteLength !== REPORT_SIZE) {
      this.stop(new Error('KM16 回包的报告编号或长度不符。'));
      return;
    }
    const bytes = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    const unhandled = pending.allowUnhandled && bytes[0] === UNHANDLED;
    const matches = pending.prefix.every((byte, i) => bytes[i] === byte || (i === 0 && unhandled));
    if (pending.reply || !matches) {
      this.stop(new Error('KM16 回包不匹配（命令 ' + hexByte(pending.prefix[0]) +
        '，收到 ' + hexByte(bytes[0]) + '）。请关闭其他键盘配置页再重新连接。'));
      return;
    }
    pending.reply = bytes.slice();
    this.finish();
  }

  finish() {
    const pending = this.pending;
    if (!pending?.sent || !pending.reply) return;
    this.pending = null;
    clearTimeout(pending.timer);
    pending.resolve(pending.reply);
  }

  request(command, args = [], {allowUnhandled = false} = {}) {
    if (this.error) return Promise.reject(this.error);
    if (this.pending) return Promise.reject(new Error('已有 HID 请求正在进行。'));
    const prefix = [command, ...args];
    const packet = new Uint8Array(REPORT_SIZE);
    packet.set(prefix);
    return new Promise((resolve, reject) => {
      const pending = {prefix, resolve, reject, allowUnhandled};
      this.pending = pending;
      pending.timer = setTimeout(() => this.stop(new Error(
        'KM16 回包超时（命令 ' + hexByte(command) + '）。请检查 USB 连接。'
      )), this.timeout);
      Promise.resolve().then(() => {
        if (this.pending === pending) return this.device.sendReport(0, packet);
      }).then(() => {
        pending.sent = true;
        this.finish();
      }).catch((error) => this.stop(new Error('无法发送 HID 报告：' + error.message)));
    });
  }

  stop(error = new Error('KM16 已断开。')) {
    if (this.error) return;
    this.error = error;
    this.device.removeEventListener('inputreport', this.onInput);
    if (this.pending) {
      const {timer, reject} = this.pending;
      this.pending = null;
      clearTimeout(timer);
      reject(error);
    }
  }
}

export class ViaSession {
  #device;
  #transport;
  #busy = false;
  #verified = false;
  #closing;

  constructor(device, timeout = 1200) {
    if (!isKM16(device)) throw new Error('不是匹配的 KM16 USB 接口（设备或报告描述不符）。');
    this.#device = device;
    this.#transport = new Transport(device, timeout);
  }

  get needsReconnect() { return Boolean(this.#transport.error); }

  #exclusive(operation) {
    if (this.#busy) return Promise.reject(new Error('键盘正在处理另一项操作。'));
    this.#busy = true;
    return Promise.resolve().then(operation).finally(() => { this.#busy = false; });
  }

  #read(layer, target) {
    return this.#transport.request(
      target.encoder ? COMMAND.getEncoder : COMMAND.getKey, [layer, ...target.address]
    ).then((packet) => fromWord(packet[4], packet[5]));
  }

  readAll() {
    return this.#exclusive(async () => {
      this.#verified = false;
      const transport = this.#transport;
      const version = await transport.request(COMMAND.version);
      if (fromWord(version[1], version[2]) !== PROFILE.version) {
        throw new Error('VIA 协议版本不匹配，已停止：需要版本 12。');
      }
      const [, layers] = await transport.request(COMMAND.layers);
      const [, macroCount] = await transport.request(COMMAND.macroCount);
      const [, hi, lo] = await transport.request(COMMAND.macroBytes);
      if (layers !== PROFILE.layers || macroCount !== PROFILE.macroCount ||
          fromWord(hi, lo) !== PROFILE.macroBytes) {
        throw new Error('固件布局不匹配（层数或宏容量不同），已停止。');
      }
      const layout = [];
      for (let layer = 0; layer < layers; layer++) {
        const values = [];
        for (const target of TARGETS) values.push(await this.#read(layer, target));
        layout.push(values);
      }
      this.#verified = true;
      return layout;
    });
  }

  readPressed() {
    return this.#exclusive(async () => {
      if (!this.#verified) throw new Error('尚未同步，请先读取完整键盘配置。');
      // VIA 12 echoes the selector and row offset. This matrix uses one byte per row.
      const packet = await this.#transport.request(
        COMMAND.getValue, [SWITCH_MATRIX_STATE, 0], {allowUnhandled: true}
      );
      if (packet[0] === UNHANDLED) return null;
      const rows = packet.subarray(3, 3 + PROFILE.rows);
      if (rows.some((row) => row >>> PROFILE.cols)) return null;
      const pressed = TARGETS.filter(({encoder, address: [row, col]}) =>
        !encoder && (rows[row] & (1 << col))
      );
      return pressed.map(({id}) => id);
    });
  }

  apply(layer, id, desired, expected) {
    return this.#exclusive(async () => {
      if (!this.#verified) throw new Error('尚未同步，请先读取完整键盘配置。');
      const target = targetsById.get(id);
      const isWord = (value) => Number.isInteger(value) && value >= 0 && value <= 0xffff;
      if (!target || !Number.isInteger(layer) || layer < 0 || layer >= PROFILE.layers ||
          !isWord(desired) || !isWord(expected) || desired === expected) {
        throw new Error('没有可写入的修改，或目标无效。');
      }
      const actual = await this.#read(layer, target);
      if (actual !== expected) {
        this.#verified = false;
        throw new Error('这个键位已被其他工具修改。本次未写入，请重新连接读取。');
      }
      try {
        await this.#transport.request(target.encoder ? COMMAND.setEncoder : COMMAND.setKey,
          [layer, ...target.address, ...toWord(desired)]);
        if (await this.#read(layer, target) !== desired) throw new Error('回读值与预览不一致。');
      } catch (error) {
        this.#verified = false;
        throw new Error('未能确认写入结果：' + error.message + ' 请重新连接查看实际键位。');
      }
      return desired;
    });
  }

  close(reason) {
    this.#verified = false;
    this.#transport.stop(reason);
    this.#closing ??= this.#device.opened ? this.#device.close() : Promise.resolve();
    return this.#closing;
  }
}
