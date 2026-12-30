// SPDX-License-Identifier: MIT
const phases = ['cold', 'warm'];

export function isExactCleanHalt(exit) {
  return exit?.code === 0 && exit?.kind === 'halt' && exit?.reason === 'halt';
}

function hasExactlyBothPhases(lines, prefix, requiredText) {
  if (!Array.isArray(lines) || lines.length !== phases.length) return false;
  return phases.every((phase) => {
    const matches = lines.filter((line) =>
      typeof line === 'string' && line.startsWith(`${prefix} phase=${phase} `));
    return matches.length === 1 && matches[0].includes(requiredText);
  });
}

export function hasRequiredGuestMarkers(markers) {
  if (!markers || typeof markers !== 'object') return false;
  return markers.identity === 'C3_ENV arch=x86_64 alpine=3.21.3' &&
    markers.result === 'C3_APP_RESULT=PASS' &&
    markers.powerdown === 'C3_GUEST_POWERDOWN' &&
    hasExactlyBothPhases(markers.python, 'C3_PY_OK', 'sum=49995000 sha256=verified') &&
    hasExactlyBothPhases(markers.npm, 'C3_NPM_OK', 'version=') &&
    markers.npm.every((line) => /version=\d+\.\d+\.\d+/.test(line)) &&
    hasExactlyBothPhases(markers.node, 'C3_NODE_OK', 'sum=49995000 sha256=verified');
}
