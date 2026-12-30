// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readdir, readFile, writeFile} from 'node:fs/promises';
import path from 'node:path';

const requiredEnv = (name) => {
  const value = process.env[name];
  assert.ok(value, `${name} must be set`);
  return value;
};
const rootfsDir = requiredEnv('C3_ROOTFS_DIR');
const linuxDir = requiredEnv('KWFEX_LINUX_DIR');
const cpuDir = requiredEnv('KWFEX_CPU_DIR');
const runId = requiredEnv('RUN_ID');
const runSha = requiredEnv('RUN_SHA');
const rootfsArtifactId = requiredEnv('ROOTFS_ARTIFACT_ID');
const outputPath = requiredEnv('RUN_MANIFEST');
assert.match(runId, /^\d+$/);
assert.match(rootfsArtifactId, /^\d+$/);
assert.match(runSha, /^[a-f0-9]{40}$/);

async function filesUnder(root) {
  const found = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, {withFileTypes: true})) {
      const filename = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(filename);
      else if (entry.isFile()) found.push(filename);
    }
  }
  await visit(root);
  return found;
}

const digest = async (filename) =>
  createHash('sha256').update(await readFile(filename)).digest('hex');
async function exactlyOne(items, description) {
  assert.equal(items.length, 1, `expected exactly one ${description}, found ${items.length}`);
  return items[0];
}

const rootfs = await exactlyOne((await filesUnder(rootfsDir))
  .filter((filename) => path.basename(filename) === 'shared-x86_64.cpio'), 'C3 shared rootfs');
const provenancePath = await exactlyOne((await filesUnder(rootfsDir))
  .filter((filename) => path.basename(filename) === 'rootfs.provenance.json'), 'Z3 staging provenance');
const baseSourcePath = await exactlyOne((await filesUnder(rootfsDir))
  .filter((filename) => path.basename(filename) === 'base-artifact-source.json'), 'Z3 source receipt');
const rootfsSha = await digest(rootfs);
const provenance = JSON.parse(await readFile(provenancePath, 'utf8'));
assert.equal(provenance.arch, 'x86_64');
assert.equal(provenance.loaderProof?.ok, true);
assert.equal(provenance.output?.sha256, rootfsSha);
const baseSource = JSON.parse(await readFile(baseSourcePath, 'utf8'));
assert.equal(baseSource.repository, 'wasys-dev/wasys');
assert.equal(baseSource.runId, '52726872617');
assert.equal(baseSource.artifactId, '18229024819');
assert.equal(baseSource.commit, 'f95aa203c72b21c4af332d4f66c79f3ec852d3ca');
assert.equal(baseSource.baseCpioSha256,
  '345cbadaaafbfd519124a804b56741316db789641fc39607a5359b3f8e9b41a8');

const kernelPins = {
  up64: 'bb1a247ea585e811466875edc196c85caa50f32b0524929111aec37f90686505',
  up32: 'fc46eee8279813e4cf787534b37ba16bdee1ef7e4ebac19691129d2d78f83b24',
  smp32: 'd5e78d8ce048288db84de0ac8a79e54238c53fa89e0be4279ac979751b13a512',
};
const linuxFiles = await filesUnder(linuxDir);
const cpuFiles = await filesUnder(cpuDir);
const kernelPaths = {};
for (const [profile, expectedSha] of Object.entries(kernelPins)) {
  kernelPaths[profile] = await exactlyOne(
    await Promise.all(linuxFiles.filter((filename) => filename.endsWith('.wasm'))
      .map(async (filename) => ({filename, sha: await digest(filename)})))
      .then((entries) => entries.filter((entry) => entry.sha === expectedSha)
        .map((entry) => entry.filename)),
    `${profile} kernel with pinned digest`,
  );
}

const archiveAtProfile = async (profile) => {
  const matches = cpuFiles.filter((filename) => {
    const components = path.relative(cpuDir, filename).split(path.sep);
    return path.basename(filename) === 'libkwfex.a' && components.includes(profile);
  });
  return exactlyOne(matches, `${profile} external CPU archive`);
};
const upArchive = await archiveAtProfile('up');
const smpArchive = await archiveAtProfile('smp');
const sourceArtifact = (artifactId, artifactName) => ({
  repository: 'wasys-dev/kwfex',
  runId: '52721160423',
  artifactId,
  artifactName,
  commit: '37096cd056ac4040ec8dd4d70ff7c4178e9e3067',
});
const linuxSource = sourceArtifact(
  '18229420799', 'upstream-linux-783e2aacf8c2edb39c85f729c1dfa6e6aea4b056');
const cpuSource = sourceArtifact(
  '18229050378', 'cpu-abi9-783e2aacf8c2edb39c85f729c1dfa6e6aea4b056');
const profile = (id, label, kernel, kernelSha, archive, cpus, worker, archiveSource) => ({
  id,
  label,
  archive: {kind: 'external', path: archive, sha256: null},
  kernel: {path: kernel, sha256: kernelSha},
  cpus,
  worker,
  source: {archive: archiveSource, kernel: linuxSource},
});
const upProfileArchive = await digest(upArchive);
const smpProfileArchive = await digest(smpArchive);
const profiles = [
  profile('up64', 'UP64', kernelPaths.up64, kernelPins.up64, upArchive, 1, false, cpuSource),
  profile('up32', 'UP32', kernelPaths.up32, kernelPins.up32, upArchive, 1, false, cpuSource),
  profile('smp32', 'SMP32', kernelPaths.smp32, kernelPins.smp32, smpArchive, 2, true, cpuSource),
];
profiles[0].archive.sha256 = upProfileArchive;
profiles[1].archive.sha256 = upProfileArchive;
profiles[2].archive.sha256 = smpProfileArchive;

const manifest = {
  schemaVersion: 2,
  mode: 'external-coverage',
  target: {
    repository: 'pithings/unkernel',
    commit: '3aa13b15fb25da369d3ce861cd1b6f6ae491624d',
    abi: 9,
    config: 'CONFIG_WASM_X86=y',
    guestArch: 'x86_64',
    guardEnabled: false,
    thunkEnabled: false,
  },
  shutdownOracle: {
    exit: {code: 0, kind: 'halt', reason: 'halt'},
    guestPowerdownMarker: 'C3_GUEST_POWERDOWN',
    requiredAppPhases: ['cold', 'warm'],
  },
  rootfs: {
    path: rootfs,
    sha256: rootfsSha,
    provenancePath,
    source: {
      repository: baseSource.repository,
      runId: baseSource.runId,
      artifactId: baseSource.artifactId,
      artifactName: baseSource.artifactName,
      commit: baseSource.commit,
    },
    producedBy: {
      repository: 'wasys-dev/wasys',
      runId,
      artifactId: rootfsArtifactId,
      artifactName: `c3-upstream-apps-rootfs-${runId}`,
      commit: runSha,
    },
  },
  profiles,
};
await writeFile(outputPath, `${JSON.stringify(manifest, null, 2)}\n`);
process.stdout.write(`${JSON.stringify({
  manifest: outputPath,
  rootfsSha256: rootfsSha,
  kernels: Object.fromEntries(Object.entries(kernelPaths).map(([id, filename]) => [id, {
    path: filename,
    sha256: kernelPins[id],
  }])),
  archives: {up: {path: upArchive, sha256: upProfileArchive}, smp: {path: smpArchive, sha256: smpProfileArchive}},
})}\n`);
