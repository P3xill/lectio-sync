import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const clients = {
  GOOGLE_FIREFOX_OAUTH_CLIENT_ID: "123456-firefox.apps.googleusercontent.com",
  GOOGLE_FIREFOX_OAUTH_CLIENT_SECRET: "GOCSPX-" + "x".repeat(24)
};

async function project(t) {
  const cwd = await mkdtemp(join(tmpdir(), "lectio-release-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await symlink(resolve("node_modules"), join(cwd, "node_modules"), "junction");
  for (const path of ["scripts", "manifests", "src", "public", "tsconfig.json", "package.json"]) {
    await cp(path, join(cwd, path), { recursive: true });
  }
  const run = (script, args = [], overrides = {}) => execFileSync(process.execPath, [`scripts/${script}.mjs`, ...args], {
    cwd, encoding: "utf8", stdio: "pipe", env: { ...process.env, ...overrides }
  });
  return { cwd, run };
}

test("Firefox rejects empty OAuth fields but supports unconfigured local builds", async t => {
  const { run } = await project(t);
  for (const key of Object.keys(clients)) {
    assert.throws(() => run("build-extension", ["firefox"], { ...clients, [key]: "" }), new RegExp(key + " must be"));
  }
  run("build-extension", ["firefox"], {
    GOOGLE_FIREFOX_OAUTH_CLIENT_ID: undefined, GOOGLE_FIREFOX_OAUTH_CLIENT_SECRET: undefined
  });
  assert.throws(() => run("package-firefox"), /Set the Firefox Desktop OAuth/);
});

test("Firefox review requires every packaged file and compares its bytes", async t => {
  const { cwd, run } = await project(t);
  const archive = join(cwd, "artifacts/lectio-sync-firefox.zip");
  const dist = join(cwd, "dist/firefox");
  run("build-extension", ["firefox"], { ...clients, CHROMIUM_OAUTH_MODE: "unrelated" });
  run("build-manifest", ["firefox"]);
  run("package-firefox");
  const files = execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" }).trim().split("\n");
  for (const name of ["manifest.json", "background.js", "content.js", "popup.html", "popup.js", "popup.css"]) {
    assert.ok(files.includes(name), name);
  }
  assert.ok(!files.some(name => /\.(svg|map|DS_Store)$/.test(name)));
  assert.match(run("reproduce-firefox", [archive]), /reproduction verified/);
  await writeFile(join(dist, "popup.html"), "changed");
  execFileSync("zip", ["-q", archive, "popup.html"], { cwd: dist });
  assert.throws(() => run("reproduce-firefox", [archive]), /Reproduction differs: popup.html/);
  execFileSync("zip", ["-qd", archive, "popup.html"]);
  assert.throws(() => run("reproduce-firefox", [archive]), /file list differs/);
});

test("the build fails when the popup no longer points at the expected source entry", async t => {
  const { cwd, run } = await project(t);
  const path = join(cwd, "src/popup/popup.html");
  await writeFile(path, (await readFile(path, "utf8")).replace("./main.ts", "./other.ts"));
  assert.throws(() => run("build-extension", ["safari"]), /Expected one popup entry for popup.js/);
});
