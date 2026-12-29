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

function resetExport() {
  const link = $('edited');
  if (link.hasAttribute('href')) URL.revokeObjectURL(link.href);
  link.removeAttribute('href');
  link.hidden = true;
}

async function verifyExport(parts) {
  const checksum = serial.match(/^GIMP_PNG_SHA256=([a-f0-9]{64})$/m)?.[1];
  const dims = serial.match(/^GIMP_PNG=([1-9]\d*)x([1-9]\d*) LIBPNG_VERIFIED$/m);
  if (!checksum || !dims || !/^GIMP_XCF=\d+x\d+ RGB=19,117,209 CONTROL_OK REOPENED$/m.test(serial))
    throw Error('Incomplete GIMP export');
  const bytes = Uint8Array.from(atob(parts.join('')), c => c.charCodeAt(0));
  const view = new DataView(bytes.buffer);
  if (bytes.length < 33 || bytes.length > 2 * 1024 * 1024 ||
      view.getUint32(0) !== 0x89504e47 || view.getUint32(4) !== 0x0d0a1a0a ||
      view.getUint32(12) !== 0x49484452 || view.getUint32(16) !== Number(dims[1]) ||
      view.getUint32(20) !== Number(dims[2])) throw Error('Invalid PNG header');
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if (Array.from(hash, b => b.toString(16).padStart(2, '0')).join('') !== checksum)
    throw Error('The downloaded bytes differ from the Linux file.');
  return new Blob([bytes], { type: 'image/png' });
}

function pick(name) {
  resetExport();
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
      'Edit a sample PNG in GIMP, reopen the saved XCF, then download the exported PNG. This batch runs without an editor window.';
    $('recipe').textContent = $('recipe').textContent.replace('codex/playground-x11', 'codex/gimp-linux-acceptance');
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
  resetExport();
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
  const params = new URL(location.href).searchParams;
  const workerParams = new URLSearchParams();
  if (app === 'gimp')
    for (const key of ['gimpMemo', 'gimpReuse'])
      if (params.has(key)) workerParams.set(key, params.get(key));
  const query = workerParams.toString();
  const workerUrl = '/linux.mjs' + (query ? '?' + query : '');
  const current = (worker = new Worker(workerUrl, { type: 'module' }));
  current.onerror = (e) => {
    if (worker === current) stop(false, 'Worker error', e.message);
  };
  // Serial can split either a marker or a base64 line between messages.
  // Keep the payload out of the scrolling console and its 48K history.
  const parts = [];
  let pendingLine = '', receiving = false, complete = false, encodedLength = 0;
  current.onmessage = async ({ data: { type, value } }) => {
    if (worker !== current) return;
    if (type === 'stage') $('phase').textContent = value;
    if (type === 'connected') {
      connected = true;
      update();
    }
    if (type === 'output') {
      let text = value.replaceAll('\r', '');
      if (app === 'gimp') {
        const lines = (pendingLine + text).split('\n');
        pendingLine = lines.pop();
        text = '';
        for (const line of lines) {
          if (!receiving && !complete && line === 'GIMP_PNG_BEGIN') receiving = true;
          else if (receiving && line === 'GIMP_PNG_END') {
            receiving = false;
            complete = true;
          } else if (receiving) {
            encodedLength += line.length;
            if (encodedLength > 2796204 || parts.length > 65536 || !/^[A-Za-z0-9+/=]*$/.test(line))
              return stop(false, 'Invalid PNG transfer', 'The export was too large or incomplete.');
            if (line) parts.push(line);
          } else text += line + '\n';
        }
        // The interactive shell prompt has no newline. Never buffer it.
        if (!launched || pendingLine.length > 4096) {
          if (receiving) return stop(false, 'Invalid PNG transfer', 'Unexpected line length.');
          text += pendingLine;
          pendingLine = '';
        }
        if (!text) return;
      }
      serial = (serial + text).slice(-48000);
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
      if (ok && image && (complete || receiving || serial.includes('GIMP_PNG='))) {
        try {
          if (!complete) throw Error('Missing end of PNG transfer');
          const file = await verifyExport(parts);
          if (current !== worker) return;
          $('edited').href = URL.createObjectURL(file);
          $('edited').hidden = false;
        } catch (error) {
          if (current === worker) stop(false, 'Export failed', error.message);
          return;
        }
      }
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
              ? complete ? 'The edited XCF was reopened and the exported PNG verified.' : 'The RGB pixel test passed.'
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
