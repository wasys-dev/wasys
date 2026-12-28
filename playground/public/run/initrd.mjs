// SPDX-License-Identifier: MIT
const encode = (s) => new TextEncoder().encode(s);
function configBytes(config, override) {
  if (config.User && !['root', '0', '0:0', 'root:root'].includes(config.User))
    throw Error('Images requiring a non-root user are not supported yet');
  const entry = config.Entrypoint ?? [],
    cmd = override ?? config.Cmd ?? [],
    env = config.Env ?? [],
    cwd = config.WorkingDir || '/';
  if (![entry, cmd, env].every(Array.isArray)) throw Error('Expected JSON argument arrays');
  const argv = [...entry, ...cmd],
    vars = [...env];
  for (const v of [
    'PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    'TERM=xterm',
    'HOME=/root',
  ]) {
    if (!vars.some((s) => typeof s === 'string' && s.startsWith(v.split('=')[0] + '='))) vars.push(v);
  }
  const fields = [cwd, ...argv, ...vars];
  if (
    fields.some((s) => typeof s !== 'string' || s.includes('\0')) ||
    !cwd.startsWith('/') ||
    !argv[0] ||
    argv.length > 255 ||
    vars.length > 255
  )
    throw Error('Invalid working directory, entry point, arguments or environment');
  const data = encode(fields.join('\0') + '\0');
  if (data.length > 65534) throw Error('Command and environment exceed 64 KiB');
  const bytes = new Uint8Array(2 + data.length);
  bytes.set([argv.length, vars.length]);
  bytes.set(data, 2);
  return bytes;
}
// newc initramfs. Length-prefixed argument counts preserve empty arguments.
export async function initrd(config, override) {
  const data = configBytes(config, override);
  const response = await fetch('/run/init.bin');
  if (!response.ok) throw Error('Cannot load image launcher');
  const init = new Uint8Array(await response.arrayBuffer());
  const chunks = [];
  let ino = 0;
  function add(name, mode, bytes = new Uint8Array()) {
    const numbers = [++ino, mode, 0, 0, 1, 0, bytes.length, 0, 0, 0, 0, name.length + 1, 0];
    const header = encode(
      '070701' + numbers.map((x) => x.toString(16).padStart(8, '0')).join('') + name + '\0',
    );
    chunks.push(header, new Uint8Array(-header.length & 3), bytes, new Uint8Array(-bytes.length & 3));
  }
  add('dev', 0o40755);
  add('root', 0o40755);
  add('init', 0o100755, init);
  add('config', 0o100400, data);
  add('TRAILER!!!', 0);
  const len = chunks.reduce((n, c) => n + c.length, 0);
  return new Uint8Array(await new Blob([...chunks, new Uint8Array(-len & 511)]).arrayBuffer());
}
