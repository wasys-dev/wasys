// SPDX-License-Identifier: MIT
import {execFileSync} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import assert from "node:assert/strict";

const {repositories} = JSON.parse(readFileSync(new URL("revisions.json", import.meta.url), "utf8"));
const tmp = mkdtempSync(join(tmpdir(), "compatibility-"));
const git = (...args) => execFileSync("git", ["-C", tmp, ...args],
  {encoding: "utf8", env: {...process.env, GIT_TERMINAL_PROMPT: "0"}}).trim();
try {
  git("init", "--quiet");
  for (const name of ["wafex", "FEX", "kwfex", "unkernel"]) {
    const sha = repositories[name];
    assert.match(sha, /^[a-f0-9]{40}$/);
    git("remote", "add", name, "https://github.com/wasys-dev/" + name + ".git");
    git("config", "remote." + name + ".promisor", "true");
    git("fetch", "--quiet", "--no-tags", "--depth=1", "--filter=blob:none", name, sha);
    assert.equal(git("rev-parse", "FETCH_HEAD"), sha);
    console.log(name, sha);
  }
  assert.equal(git("ls-tree", repositories.wafex, "External/FEX"),
    "160000 commit " + repositories.FEX + "\tExternal/FEX");
} finally {
  rmSync(tmp, {recursive: true, force: true});
}
