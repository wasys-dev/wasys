// SPDX-License-Identifier: MIT
const $ = (id) => document.getElementById(id);
const canvas = $('display'),
  ctx = canvas.getContext('2d', { alpha: false });
const files = $('file');
let app, worker, clock, animation, started, stopping, displayOpen, pending, launched, connected;
let serial = '',
  lastFrame = 0;
function post(type, value) {
  worker?.postMessage({ type, value });
}

function pick(name) {
  app = name;
  files.value = '';
  $('run').disabled = true;
  $('x11').setAttribute('aria-pressed', app === 'x11');
  $('blender').setAttribute('aria-pressed', app === 'blender');
  const oci = app === 'oci';
  const gimp = app === 'gimp';
  $('gimp').setAttribute('aria-pressed', gimp);
  $('oci').setAttribute('aria-pressed', oci);
  const x = app === 'x11',
    label = x ? 'X11' : oci ? 'OCI' : gimp ? 'GIMP' : 'Blender';
  $('title').textContent = x ? 'X11 display' : oci ? 'OCI console' : gimp ? 'GIMP batch' : 'Blender CLI';
  $('mem').textContent = x || oci ? '512 MiB' : '1536 MiB';
  $('run').textContent = 'Start ' + label;
  $('note').textContent =
    'Choose the ' + label + ' image built with the script below. It stays on this device.';
  $('recipe').textContent =
    'git clone --depth 1 --branch codex/playground-x11 https://github.com/wasys-dev/wasys.git\ncd wasys/playground\n' +
    (oci ? 'sh oci/python.sh' : 'bash x11/build.sh ' + app) +
    '\n# Open dist/lab/apps.ext4 in this page.';
  $('phase').textContent = x ? 'X.Org on Linux' : 'Blender in background mode';
  $('hint').textContent = x
    ? 'Move the pointer to steer xeyes. Click the calculator to try an expression.'
    : 'Read Camera, Cube and Light from a factory scene using Blender’s Python API. No graphical window opens.';
  if (gimp) {
    $('phase').textContent = 'GIMP batch mode';
    $('hint').textContent =
      'Create an RGB image, write and read a pixel, then delete the image. No editor window opens. Allow 15–30 minutes.';
    $('recipe').textContent = $('recipe').textContent.replace('codex/playground-x11', 'codex/gimp-startup');
  }
  if (oci) {
    $('phase').textContent = 'Run an image command';
    $('hint').textContent =
      'The example pulls the official amd64 Python image from Docker Hub and runs an in-memory SQLite query. Only trusted, root, shell-based images are supported.';
  }
  $('preview').hidden = !x;
  $('status').textContent = 'Idle';
  $('status').dataset.mode = 'off';
  $('time').textContent = '0 s';
  $('jit').textContent = '0 JIT installs';
  $('output').textContent = '';
}
function stop(ok, title, message) {
  clearInterval(clock);
  cancelAnimationFrame(animation);
  worker?.terminate();
  worker = null;
  $('stop').disabled = true;
  $('stop').textContent = 'Stop';
  $('status').textContent = ok ? 'Closed' : 'Stopped';
  $('status').dataset.mode = ok ? 'off' : 'error';
  $('phase').textContent = title;
  $('hint').textContent = message;
  $('loader').hidden = canvas.hidden = true;
  $('intro').hidden = false;
  $('run').disabled = !files.files.length;
  $('gimp').disabled = $('oci').disabled = $('blender').disabled = $('x11').disabled = files.disabled = false;
  if (!ok) $('trace').open = true;
}
function frame(time) {
  if (!pending && time - lastFrame >= 80 && !document.hidden) {
    pending = true;
    lastFrame = time;
    post('frame');
  }
  animation = requestAnimationFrame(frame);
}
function draw(data) {
  pending = false;
  if (!data) return;
  if (data.width !== 640 || data.height !== 400)
    return stop(false, 'Unexpected display mode', 'Check the disk build.');
  ctx.putImageData(new ImageData(data.data, data.width, data.height), 0, 0);
  canvas.hidden = false;
  $('intro').hidden = true;
  $('status').textContent = 'Live';
  $('status').dataset.mode = 'running';
}
function update() {
  if (!launched && connected && /^\/ # /m.test(serial)) {
    launched = true;
    const current = worker;
    setTimeout(() => {
      if (current !== worker) return;
      const command =
        'mount -t proc proc /proc && mount -t tmpfs tmpfs /tmp && ' +
        (app === 'oci' ? 'sh /wasys-start' : '/usr/local/bin/probe.sh ' + app);
      post('input', command + (app === 'x11' ? ' &\n' : '; echo STATUS=$?; sync; poweroff -f\n'));
    }, 350);
    $('phase').textContent =
      app === 'x11'
        ? 'Starting X.Org'
        : app === 'oci'
          ? 'Starting the image command'
          : app === 'gimp'
            ? 'Starting GIMP under Xvfb'
            : 'Opening the Blender scene';
  }
  if (app === 'gimp') {
    if (serial.includes('GIMP_IMAGE=')) $('phase').textContent = 'Finishing the batch';
    else if (serial.includes('INIT: gimp_restore')) $('phase').textContent = 'Loading the GIMP plug-in';
    else if (serial.includes('X_SERVER')) $('phase').textContent = 'Loading GIMP';
  }
  if (app === 'x11' && !displayOpen && /^X_DISPLAY$/m.test(serial)) {
    displayOpen = true;
    $('phase').textContent = 'Waiting for the screen';
    animation = requestAnimationFrame(frame);
  }
  if (
    launched &&
    !stopping &&
    /^(?:Segmentation fault|Unexpected XWD|XTEST unavailable|fb0 mmap:|X_FAILED)/m.test(serial)
  )
    stop(false, 'Application failed', 'See the Linux console for details.');
}
function launch() {
  if (worker || !files.files.length) return;
  if (!crossOriginIsolated || !WebAssembly.Suspending || !WebAssembly.promising)
    return stop(false, 'Browser support required', 'Open this page in a recent Chrome or Edge.');
  $('output').textContent = serial = '';
  $('trace').open = app !== 'x11';
  $('jit').textContent = '0 JIT installs';
  $('run').disabled =
    files.disabled =
    $('gimp').disabled =
    $('oci').disabled =
    $('blender').disabled =
    $('x11').disabled =
      true;
  $('preview').hidden = true;
  $('stop').disabled = $('loader').hidden = false;
  $('status').textContent = 'Starting';
  $('status').dataset.mode = 'boot';
  $('phase').textContent = 'Reading the disk';
  $('hint').textContent = 'Cold startup may take several minutes. Open the Linux console to see progress.';
  started = performance.now();
  clock = setInterval(() => {
    $('time').textContent = Math.floor((performance.now() - started) / 1000) + ' s';
  }, 500);
  pending = displayOpen = launched = connected = stopping = false;
  const current = (worker = new Worker('/linux.mjs', { type: 'module' }));
  current.onerror = (e) => {
    if (worker === current) stop(false, 'Worker error', e.message);
  };
  current.onmessage = ({ data: { type, value } }) => {
    if (worker !== current) return;
    if (type === 'stage') $('phase').textContent = value;
    if (type === 'connected') {
      connected = true;
      update();
    }
    if (type === 'output') {
      serial = (serial + value.replaceAll('\r', '')).slice(-48000);
      $('output').textContent = serial.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
      $('output').scrollTop = $('output').scrollHeight;
      update();
    }
    if (type === 'installs') $('jit').textContent = value.toLocaleString('en-US') + ' JIT installs';
    if (type === 'frame') draw(value);
    if (type === 'error') stop(false, 'Runtime failed', value);
    if (type === 'stopped') {
      console.info('Lab shutdown', JSON.stringify(value));
      const image =
        app === 'gimp' &&
        /^GIMP_IMAGE=64x48 RGB=19,117,209 DELETED$/m.test(serial) &&
        serial.includes('batch command executed successfully');
      const scene = serial.match(/^BLENDER_SCENE .+$/m)?.[0];
      const ok =
        /^STATUS=0$/m.test(serial) &&
        serial.includes('reboot: Power down') &&
        (app === 'x11' ? displayOpen : app === 'gimp' ? image : app === 'oci' || scene?.includes('Cube'));
      stop(
        ok,
        ok
          ? app === 'oci'
            ? 'Command exited successfully'
            : image
              ? 'Pixel verified'
              : scene
                ? 'Scene loaded'
                : 'Linux powered off'
          : 'Incomplete run',
        ok
          ? app === 'oci'
            ? 'See the Linux console below for output.'
            : image
              ? 'GIMP read back RGB (19, 117, 209) and deleted the 64 × 48 image.'
              : scene || 'The X server exited and Linux shut down.'
          : 'Check the Linux console and the selected image.',
      );
    }
  };
  post('boot', { app, file: files.files[0], cols: 100, rows: 30 });
}
$('gimp').onclick = () => pick('gimp');
$('oci').onclick = () => pick('oci');
$('x11').onclick = () => pick('x11');
$('blender').onclick = () => pick('blender');
files.onchange = () => {
  $('run').disabled = !files.files.length;
};
$('run').onclick = launch;
$('stop').onclick = () => {
  if (!displayOpen || stopping)
    return stop(false, 'Session terminated', 'The worker was stopped before a clean shutdown.');
  stopping = true;
  $('stop').textContent = 'Force stop';
  post('input', 'touch /tmp/stop-x11; wait $!; echo STATUS=$?; sync; poweroff -f\n');
};
$('expand').onclick = () => {
  $('expand').textContent = document.body.classList.toggle('expanded') ? 'Restore' : 'Expand';
};
function move(e) {
  const box = canvas.getBoundingClientRect();
  const scale = Math.min(box.width / 640, box.height / 400);
  const x = (e.clientX - box.left - box.width / 2) / (640 * scale) + 0.5;
  const y = (e.clientY - box.top - box.height / 2) / (400 * scale) + 0.5;
  if (x < 0 || x >= 1 || y < 0 || y >= 1) return false;
  post('pointer', { x, y });
  return true;
}
const button = (e) => [272, 274, 273][e.button];
canvas.onpointermove = move;
canvas.onpointerdown = (e) => {
  if (!move(e) || button(e) === undefined) return;
  canvas.focus();
  canvas.setPointerCapture(e.pointerId);
  post('button', { code: button(e), down: true });
};
canvas.onpointerup = (e) => {
  if (button(e) !== undefined) post('button', { code: button(e), down: false });
};
canvas.oncontextmenu = (e) => e.preventDefault();
canvas.onpointercancel = canvas.onblur = () => post('release');
const keys = {
  Enter: 28,
  Backspace: 14,
  Minus: 12,
  Equal: 13,
  Slash: 53,
  Period: 52,
  ShiftLeft: 42,
  ShiftRight: 54,
  Escape: 1,
  NumpadAdd: 78,
  NumpadSubtract: 74,
  NumpadMultiply: 55,
  NumpadDivide: 98,
  NumpadEnter: 96,
};
canvas.onkeydown = canvas.onkeyup = (e) => {
  const code = /^Digit\d$/.test(e.code)
    ? Number(e.code[5] || 0) === 0
      ? 11
      : Number(e.code[5]) + 1
    : keys[e.code];
  if (!code || e.metaKey || e.ctrlKey || e.altKey) return;
  e.preventDefault();
  post('key', { code, down: e.type === 'keydown' });
};
pick('x11');
