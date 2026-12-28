// SPDX-License-Identifier: MIT
import { Terminal } from './xterm.mjs';
import { FitAddon } from './fit.mjs';
import { icon } from './art.mjs';

const $ = (id) => document.getElementById(id);
for (const i of document.querySelectorAll('i[data-icon]')) i.innerHTML = icon(i.dataset.icon);
const term = new Terminal({
  theme: {
    background: '#0c1426',
    foreground: '#e4edff',
    cursor: '#8eeed1',
    selectionBackground: '#335591',
    blue: '#82b5ff',
  },
  fontFamily: 'Plex, monospace',
  fontSize: innerWidth < 571 ? 13 : 15,
  lineHeight: 1.23,
  cursorBlink: true,
  scrollback: 3500,
  allowProposedApi: false,
});
const fit = new FitAddon();
term.loadAddon(fit);
term.open($('tty'));
const dims = () => ({ cols: term.cols, rows: term.rows });
let worker, timer, connected, mounting, bootLog, ready, tail, prompt, start;
function post(type, value) {
  worker?.postMessage({ type, value });
}
term.onResize(() => post('size', dims()));
new ResizeObserver(() => fit.fit()).observe($('tty'));
document.fonts.load('15px Plex').then(() => {
  term.refresh(0, term.rows - 1);
  fit.fit();
});

function availability(atShell) {
  prompt = atShell;
  for (const b of $('commands').children) b.disabled = !prompt;
  $('power').disabled = !prompt;
}
function input(text) {
  if (!ready) return;
  tail = '';
  availability(false);
  post('input', text);
}
// BusyBox asks for the cursor position immediately after every prompt.
// Answer the query without marking the command line as edited.
term.onData((data) => {
  if (/^\x1b\[\d+;\d+R$/.test(data)) post('input', data);
  else input(data);
});
const commands = [
  ['Machine architecture', 'uname -m'],
  ['Alpine version', 'cat /etc/alpine-release'],
  ['Running processes', 'ps'],
  ['Memory usage', 'free -m'],
  ['Shell pipeline', "printf 'a\\nb\\nc\\n' | wc -l"],
  ['Child exit status', "sh -c 'exit 42'; echo $?"],
];
for (const [label, command] of commands) {
  const b = document.createElement('button');
  b.innerHTML = '<span>' + label + '<code></code></span><i>' + icon('play') + '</i>';
  b.querySelector('code').textContent = command;
  b.onclick = () => {
    if (prompt) input(command + '\r');
    if (matchMedia('(pointer: fine)').matches) term.focus();
  };
  $('commands').append(b);
}
const keys = ['\x1b', '\t', '\x03', '\x04', '\x1b[D', '\x1b[A', '\x1b[B', '\x1b[C'];
Array.from(document.querySelectorAll('.keys button')).forEach((b, i) => {
  b.onclick = () => input(keys[i]);
});
function status(text, mode) {
  $('status').textContent = text;
  $('status').dataset.mode = mode;
}
function stop() {
  clearTimeout(timer);
  worker?.terminate();
  worker = null;
  ready = false;
  availability(false);
}
function fail(title, message, retry = true) {
  stop();
  status('Offline', 'error');
  $('stage').textContent = title;
  $('detail').textContent = message;
  $('loader').hidden = true;
  $('splash').hidden = false;
  $('retry').hidden = !retry;
}
function welcome() {
  const lines = [
    '█   █  ▄▀▀▄  █▀▀▀  █  █  █▀▀▀',
    '█ █ █  █▄▄█  ▀▀▀█  ▀▄▄▀  ▀▀▀█',
    '▀▄▀▄▀  █  █  ▄▄▄█   ██   ▄▄▄█',
  ];
  term.writeln('');
  lines.forEach((line, i) =>
    term.writeln('\x1b[38;2;' + ['113;215;255', '96;183;255', '89;153;255'][i] + 'm' + line + '\x1b[0m'),
  );
  term.writeln('\r\n\x1b[38;2;160;180;214mType a command or try a shortcut.\x1b[0m\r\n');
}
function output(text) {
  tail = (tail + text).slice(-256);
  const clean = tail.replace(/\x1b\[6n$/, '');
  const shell = /(?:^|[\r\n])\/[^\r\n]* # $/.test(clean);
  if (!ready) {
    bootLog += text;
    if (bootLog.length > 65536) bootLog = bootLog.slice(-65536);
    if ($('info').open && !$('bootlog').hidden) $('bootlog').textContent = bootLog;
    if (text) $('stage').textContent = 'Booting Linux';
    if (!connected || !shell) return;
    if (!mounting) {
      // The release starts an interactive shell on a read-only root.
      // Let xterm answer BusyBox's cursor query before sending the init line.
      if (!tail.endsWith('\x1b[6n')) return;
      mounting = true;
      const current = worker;
      term.write(tail.split(/[\r\n]/).at(-1), () => {
        setTimeout(() => {
          if (worker === current)
            post(
              'input',
              'mount -t proc proc /proc && mount -t tmpfs -o size=64m,mode=1777 tmpfs /tmp && echo PLAYGROUND_READY\r',
            );
        }, 350);
      });
      tail = '';
      return;
    }
    if (!/^PLAYGROUND_READY$/m.test(bootLog.replaceAll('\r', '')))
      return fail('Could not mount /proc or /tmp', 'Open the boot log for details.');
    term.reset();
    clearTimeout(timer);
    ready = true;
    $('splash').hidden = true;
    status('Running', 'running');
    $('status').title = 'Shell ready in ' + ((performance.now() - start) / 1000).toFixed(1) + ' s';
    post('size', dims());
    welcome();
    term.write(tail.split(/[\r\n]/).at(-1));
    if (matchMedia('(pointer: fine)').matches && !$('info').open) term.focus();
  } else term.write(text);
  availability(shell);
}
function boot() {
  stop();
  term.reset();
  start = performance.now();
  connected = mounting = false;
  bootLog = tail = '';
  $('jit').textContent = '0 JIT installs';
  $('splash').hidden = $('loader').hidden = false;
  $('retry').hidden = true;
  $('stage').textContent = 'Preparing the runtime';
  $('detail').textContent = 'First boot loads about 42 MiB of runtime files.';
  status('Booting', 'boot');
  if (!crossOriginIsolated || typeof SharedArrayBuffer === 'undefined')
    return fail('Cross-origin isolation required', 'Open the playground in a separate tab over HTTPS.');
  if (!WebAssembly.Suspending || !WebAssembly.promising)
    return fail(
      'WebAssembly JSPI unavailable',
      'Open this page in a current desktop Chrome or Edge with JSPI and Memory64.',
      false,
    );
  if (!WebAssembly.validate(Uint8Array.of(0, 97, 115, 109, 1, 0, 0, 0, 5, 3, 1, 4, 0)))
    return fail('WebAssembly Memory64 unavailable', 'Try a current desktop Chrome or Edge.', false);
  const current = (worker = new Worker('./linux.mjs', { type: 'module' }));
  timer = setTimeout(
    () => fail('Boot timed out', 'Inspect the boot log and restart the terminal.'),
    120000,
  );
  current.onerror = (e) => {
    if (worker === current) fail('Runtime error', e.message || 'Unable to load the Linux worker.');
  };
  current.onmessage = ({ data: { type, value } }) => {
    if (worker !== current) return;
    if (type === 'stage') $('stage').textContent = value;
    if (type === 'connected') {
      connected = true;
      output('');
    }
    if (type === 'output') output(value);
    if (type === 'installs') $('jit').textContent = value.toLocaleString('en-US') + ' JIT installs';
    if (type === 'error') fail('Linux stopped', value);
    if (type === 'stopped') {
      stop();
      $('splash').hidden = true;
      $('jit').textContent = value.installed.toLocaleString('en-US') + ' JIT installs';
      status('Stopped', 'off');
      console.info('Linux shutdown', JSON.stringify(value));
      term.writeln('\r\n\x1b[36mPowered off. Click Restart to boot again.\x1b[0m');
    }
  };
  post('boot', dims());
}
$('power').onclick = () => input('sync; poweroff -f\r');
$('restart').onclick = () => {
  if (!ready || confirm('Restart Linux? All files in this session will be lost.')) boot();
};
$('retry').onclick = boot;
$('expand').onclick = () => {
  const big = document.body.classList.toggle('expanded');
  const label = big ? 'Restore terminal' : 'Expand terminal';
  $('expand').title = label;
  $('expand').setAttribute('aria-label', label);
  $('expand').innerHTML = icon(big ? 'shrink' : 'expand');
  if (ready) term.focus();
};
function show(log) {
  $('heading').textContent = log ? 'Boot log' : 'How it works';
  $('explanation').hidden = log;
  $('bootlog').hidden = !log;
  $('bootlog').textContent = bootLog || 'Waiting for kernel output…';
  $('info').showModal();
}
$('log').onclick = () => show(true);
$('how').onclick = () => show(false);
fit.fit();
boot();
