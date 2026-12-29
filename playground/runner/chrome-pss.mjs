// SPDX-License-Identifier: MIT
// Linux PSS of the Playwright-owned browser tree only. No polling or GC.
import {readdir, readFile} from 'node:fs/promises';

function parseStat(text) {
  // comm may contain spaces and parentheses. Fields after it start at state.
  const end = text.lastIndexOf(')');
  const fields = text.slice(end + 2).trim().split(/\s+/);
  const ppid = Number(fields[1]), start = fields[19];
  if (end < 0 || !Number.isSafeInteger(ppid) || ppid < 0 || !/^\d+$/.test(start ?? ''))
    throw Error('Invalid process stat');
  return {ppid, start};
}

const proc = (pid, name) => '/proc/' + pid + '/' + name;
const stat = async pid => parseStat(await readFile(proc(pid, 'stat'), 'utf8'));
const gone = err => err?.code === 'ENOENT' || err?.code === 'ESRCH';
const unavailable = reason => ({available:false, reason});

export async function sampleChromePss(browser, context, page) {
  if (process.platform !== 'linux') return unavailable('not-linux');
  const exclusive = () => browser.contexts().length === 1 &&
    browser.contexts()[0] === context && context.pages().length === 1 &&
    context.pages()[0] === page;
  if (!exclusive()) return unavailable('multiple-or-missing-pages');
  let session;
  try {
    session = await browser.newBrowserCDPSession();
    const {processInfo} = await session.send('SystemInfo.getProcessInfo');
    const roots = processInfo?.filter(p => p.type === 'browser') ?? [];
    if (roots.length !== 1 || !Number.isSafeInteger(roots[0].id) ||
        roots[0].id <= 1 || roots[0].id === process.pid)
      return unavailable('ambiguous-browser');
    const rootPid = roots[0].id;

    // Read only stat for the process inventory; smaps is read solely for
    // descendants of the CDP browser. Never include the Node runner.
    const ids = (await readdir('/proc')).filter(s => /^[1-9]\d*$/.test(s)).map(Number);
    const processes = new Map();
    for (let i = 0; i < ids.length; i += 32) {
      const batch = await Promise.all(ids.slice(i, i + 32).map(async pid => {
        try { return [pid, await stat(pid)]; }
        catch (err) { if (gone(err)) return null; throw err; }
      }));
      for (const item of batch) if (item) processes.set(item[0], item[1]);
    }
    const root = processes.get(rootPid);
    if (!root) return unavailable('process-race');
    let ancestor = rootPid;
    const visited = new Set();
    while (ancestor !== process.pid && ancestor > 1 && !visited.has(ancestor)) {
      visited.add(ancestor);
      ancestor = processes.get(ancestor)?.ppid ?? 0;
    }
    if (ancestor !== process.pid) return unavailable('browser-not-owned');

    const children = new Map();
    for (const [pid, {ppid}] of processes) {
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(pid);
    }
    const tree = new Set([rootPid]), queue = [rootPid];
    for (let i = 0; i < queue.length; ++i) {
      for (const pid of children.get(queue[i]) ?? []) {
        if (!tree.has(pid)) { tree.add(pid); queue.push(pid); }
      }
    }
    // The browser-scoped CDP list must agree with the OS tree. A process
    // disappearing or crossing namespaces makes the entire sample unusable.
    if (!processInfo.every(p => Number.isSafeInteger(p.id) && tree.has(p.id)))
      return unavailable('process-race');

    let pssKiB = 0;
    for (const pid of queue) {
      const before = processes.get(pid);
      const first = await stat(pid);
      if (first.start !== before.start || first.ppid !== before.ppid)
        return unavailable('process-race');
      const smaps = await readFile(proc(pid, 'smaps_rollup'), 'utf8');
      const match = /^Pss:\s+(\d+)\s+kB$/m.exec(smaps);
      if (!match) return unavailable('pss-unavailable');
      const last = await stat(pid);
      if (last.start !== before.start || last.ppid !== before.ppid)
        return unavailable('process-race');
      pssKiB += Number(match[1]);
      if (!Number.isSafeInteger(pssKiB)) return unavailable('pss-unavailable');
    }
    if (!exclusive()) return unavailable('multiple-or-missing-pages');
    return {available:true, rootPid, rootStart:root.start, processes:queue.length, pssKiB};
  } catch (err) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM') return unavailable('permission-denied');
    if (gone(err)) return unavailable('process-race');
    return unavailable('sampling-unavailable');
  } finally {
    if (session) await session.detach().catch(() => {});
  }
}

export function compareChromePss(before, after) {
  const comparable = !!(before?.available && after?.available &&
    before.rootPid === after.rootPid && before.rootStart === after.rootStart);
  return {
    scope:'playwright-chrome-process-tree', unit:'KiB',
    beforeExitCommand:before, afterVmShutdown:after, comparable,
    deltaKiB:comparable ? after.pssKiB - before.pssKiB : null,
    ...(!comparable ? {reason:before?.available && after?.available
      ? 'browser-changed' : 'sample-unavailable'} : {}),
  };
}
