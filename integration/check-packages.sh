#!/usr/bin/env bash
# SPDX-License-Identifier: MIT
set -euo pipefail
cd "$(dirname "$0")/.."
sdk=$PWD
runtime=$(realpath "${1:?pass an unkernel checkout}")
out=$(realpath -m "${2:?pass a new output directory}")
mkdir "$out"
scratch=$(mktemp -d)
trap 'rm -rf -- "$scratch"' EXIT
mkdir -p "$scratch/runtime" "$scratch/consumer" "$scratch/standalone"
# Copy only build inputs. Never resolve dist or dependencies from a sibling checkout.
cp -R "$runtime"/{js,scripts,package.json,tsconfig.json,tsconfig.build.json,README.md,LICENSE-MIT,THIRD-PARTY.md} "$scratch/runtime/"
ln -s "$sdk/node_modules" "$scratch/runtime/node_modules"
npm run build -w packages/core
npm test -w packages/core
node "$scratch/runtime/scripts/build-tsc.mjs"
cp integration/revisions.json "$out/"
git rev-parse HEAD > "$out/wasys.sha"
git -C "$runtime" rev-parse HEAD > "$out/unkernel.sha"
node --version > "$out/node.version"
npm --version > "$out/npm.version"
# Stage the two compiled dependencies without their development scripts.
for dir in packages/core "$scratch/runtime"; do
  stage=$(mktemp -d "$scratch/payload.XXXXXXXX")
  node --input-type=module - "$dir" "$stage" <<'JS'
import fs from 'node:fs';
import path from 'node:path';
const [dir, stage] = process.argv.slice(2);
const read = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const pkg = read(path.join(dir, 'package.json'));
const pins = read('integration/revisions.json').versions;
if (!Object.hasOwn(pins, pkg.name) || pins[pkg.name] !== pkg.version || pkg.private)
  throw Error('Unexpected package identity');
for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
  if (pins[name] !== version) throw Error('Unpinned dependency ' + name);
}
for (const field of ['scripts', 'devDependencies', 'packageManager']) delete pkg[field];
for (const file of pkg.files) {
  if (!/^[a-z0-9_.-]+$/i.test(file) || file.startsWith('.')) throw Error(file);
  fs.cpSync(path.join(dir, file), path.join(stage, file), {recursive: true});
}
fs.writeFileSync(path.join(stage,'package.json'), JSON.stringify(pkg, null, 2) + '\n');
JS
  (cd "$stage" && npm pack --ignore-scripts --silent --pack-destination "$out")
done
# Ship the workspace as npm sees it, including the actual export map and types.
npm pack --workspace=@wasys-dev/wasys --ignore-scripts --silent --pack-destination "$out"
node --input-type=module - "$out" <<'JS'
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
const {versions} = JSON.parse(readFileSync('integration/revisions.json', 'utf8'));
const version = versions['@wasys-dev/wasys'];
const file = join(process.argv[2], 'wasys-dev-wasys-' + version + '.tgz');
const contents = execFileSync('tar', ['-tzf', file], {encoding: 'utf8'}).trim().split('\n');
const expected = ['LICENSE', 'README.md', 'package.json', 'unkernel.mjs', 'unkernel.d.mts',
                  'unkernel-web.mjs', 'unkernel-web.d.mts'];
assert.deepEqual(contents.sort(), expected.map(name => 'package/' + name).sort());
JS
for pkg in "$out"/*.tgz; do
  tar -tzf "$pkg" > "$pkg.files"
  if grep -Ei '\.(wasm|cpio|img|iso|erofs|node|nar|zst|zip|so|a|o)$|(^|/)(node_modules|\.env|\.npmrc|\.git)/?' "$pkg.files"; then
    echo "Unexpected SDK payload in $pkg" >&2
    exit 1
  fi
done
install_local() {
  printf '%s\n' '{"private":true,"type":"module"}' > package.json
  npm install --offline --ignore-scripts --no-audit --no-fund --cache "$PWD/cache" "$@"
  npm ls --all
}
(
  cd "$scratch/standalone"
  install_local "$out"/wasys-dev-{core,unkernel}-*.tgz
  test ! -e node_modules/@wasys-dev/wasys
  node --input-type=module -e 'import {createKernel, fetchDistro} from "@wasys-dev/unkernel";
    if ([createKernel, fetchDistro].some(f => typeof f !== "function")) process.exit(1)'
)
cp integration/check-entries.mjs "$scratch/consumer"
(
  cd "$scratch/consumer"
  install_local "$out"/*.tgz
  node check-entries.mjs
  printf '%s\n' 'import { createKernel, fetchDistro } from "@wasys-dev/wasys/unkernel";' \
    'import * as sdk from "@wasys-dev/unkernel";' \
    'const api: [typeof sdk.createKernel, typeof sdk.fetchDistro] = [createKernel, fetchDistro];' > client.mts
  "$sdk/node_modules/.bin/tsc" --noEmit --skipLibCheck --module nodenext --target es2023 client.mts
)
(cd "$out" && sha256sum ./*.tgz > SHA256SUMS && sha256sum -c SHA256SUMS)
