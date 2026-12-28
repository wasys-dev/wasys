// SPDX-License-Identifier: MIT
import { Terminal } from '/xterm.mjs';
import { FitAddon } from '/fit.mjs';
import { reference } from './reference.mjs';
const $ = (id) => document.getElementById(id);
const term = new Terminal({
  theme: { background: '#0c1426', foreground: '#e4edff', cursor: '#8eeed1' },
  fontFamily: 'Plex, monospace',
  fontSize: innerWidth < 571 ? 13 : 15,
  lineHeight: 1.2,
  cursorBlink: true,
});
const fit = new FitAddon();
term.loadAddon(fit);
term.open($('tty'));
new ResizeObserver(() => fit.fit()).observe($('tty'));
await document.fonts.load('15px Plex');
fit.fit();
term.writeln(
  '\x1b[36mWasys  ·  x86-64 Linux\x1b[0m\r\n\r\nChoose a public image and press Run image.\r\nFor interactive shells, type exit to shut down.',
);
const dims = () => ({ cols: term.cols, rows: term.rows });
let worker,
  metrics = {};
const post = (type, value) => worker?.postMessage({ type, value });
term.onData((v) => post('input', v));
term.onResize(() => post('size', dims()));
function status(message, mode = 'busy') {
  $('stage').textContent = message;
  $('stage').dataset.mode = mode;
}
function enable(enabled) {
  for (const el of document.querySelectorAll('#run,#name,#args,.choices button,#clear'))
    el.disabled = !enabled;
  $('stop').disabled = enabled;
}
function stop(message, mode = 'off') {
  worker?.terminate();
  worker = null;
  enable(true);
  status(message, mode);
}
function error(message) {
  term.writeln('\r\n\x1b[31m' + message.replace(/[\x00-\x1f\x7f]/g, ' ') + '\x1b[0m');
  stop(message, 'error');
}
const fmt = (n) =>
  n == null
    ? '—'
    : n < 1024
      ? n + ' B'
      : n < 1048576
        ? (n / 1024).toFixed(1) + ' KiB'
        : (n / 1048576).toFixed(2) + ' MiB';
function update(values) {
  Object.assign(metrics, values);
  if (values.stage) status(values.stage);
  $('digest').textContent = metrics.id?.slice(7, 19) ?? '—';
  $('digest').title = metrics.id ?? '';
  $('download').textContent = fmt(metrics.received);
  $('cache').textContent = metrics.cache ?? '—';
  $('size').textContent = fmt(metrics.size);
  $('bytes').textContent = fmt(metrics.read);
  $('reads').textContent = (metrics.reads || 0) + ' disk reads';
}
function start(type, value) {
  if (worker) return;
  metrics = {};
  update({});
  enable(false);
  let booting = true,
    bootLog = '';
  worker = new Worker('./worker.mjs', { type: 'module' });
  worker.onerror = (e) => error(e.message || 'Worker failed');
  worker.onmessage = ({ data: { type, value } }) => {
    if (type === 'error') {
      if (booting) $('boot-log').textContent = bootLog;
      error(value);
    }
    if (type === 'progress') update(value);
    if (type === 'output') {
      if (!booting) term.write(value);
      else {
        bootLog = (bootLog + value).slice(-65536);
        const end = /WASYS_READY\r?\n/.exec(bootLog);
        if (end) {
          booting = false;
          $('boot-log').textContent = bootLog.slice(0, end.index);
          term.write(bootLog.slice(end.index + end[0].length));
        }
      }
    }
    if (type === 'running') {
      status('Running', 'running');
      term.focus();
    }
    if (type === 'cleared') stop('Image cache cleared');
    if (type === 'done') {
      console.info('Image shutdown ' + JSON.stringify({ ...metrics, ...value }));
      stop('Exited ' + value.code, value.code ? 'error' : 'off');
    }
  };
  post(type, value);
}
$('launch').onsubmit = (e) => {
  e.preventDefault();
  if (worker) return;
  term.reset();
  $('boot-log').textContent = '';
  try {
    const name = $('name').value.trim();
    reference(name);
    const command = $('args').value.trim() ? JSON.parse($('args').value) : null;
    if (!crossOriginIsolated || !WebAssembly.Suspending)
      throw Error('Requires cross-origin isolation and WebAssembly JSPI. Try recent Chrome.');
    status('Starting');
    start('boot', { name, command, ...dims() });
  } catch (e) {
    error(e.message);
  }
};
$('stop').onclick = () => stop('Stopped by user');
$('clear').onclick = () => start('clear');
for (const b of document.querySelectorAll('.choices button'))
  b.onclick = () => {
    $('name').value = b.textContent;
    $('args').value = '';
    $('name').focus();
  };
