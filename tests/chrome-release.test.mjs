import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { publish, versionKey } from "../scripts/chrome-release.mjs";

const version = "0.4.5.1";
const zip = Buffer.from("test");
const revision = (state, ...versions) => ({ state, distributionChannels: versions.map(crxVersion => ({ crxVersion })) });
const live = { publishedItemRevisionStatus: revision("PUBLISHED", "0.4.5") };
const uploaded = { uploadState: "SUCCEEDED", crxVersion: version };
function mock(...responses) {
  const calls = [];
  const run = (options = {}) => publish({
    publisher: "publisher-id", token: "secret", version, zip, isCurrent: () => true,
    request: async (url, options) => {
      calls.push({ url, ...options });
      const response = responses.shift();
      assert.ok(response);
      return response instanceof Response ? response : Response.json(response);
    },
    ...options
  });
  return { calls, run };
}

test("Chrome manifest versions compare numerically with trailing zeros", async () => {
  const manifest = JSON.parse(await readFile("manifests/manifest.chrome.json", "utf8"));
  versionKey(manifest.version);
  assert.equal(versionKey("0.4.5"), versionKey("0.4.5.0"));
  assert.ok(versionKey("0.4.10") > versionKey("0.4.9.65535"));
  assert.ok(versionKey("65535.65535.65535.65535") > versionKey("65535.65535.65535.65534"));
  for (const bad of ["0", "0.0.0", "01", "0.4.65536", "1.2.3.4.5", "1.x", undefined]) {
    assert.throws(() => versionKey(bad));
  }
});

test("empty GitHub OAuth variables fail the build before packaging", () => {
  for (const [script, key] of [["build-extension", "GOOGLE_BRAVE_OAUTH_CLIENT_ID"], ["build-manifest", "GOOGLE_OAUTH_CLIENT_ID"]]) {
    const result = spawnSync(process.execPath, [`scripts/${script}.mjs`, "chrome"], {
      env: { ...process.env, [key]: "" }, encoding: "utf8"
    });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.includes(key + " must be a valid"));
  }
});

test("uploads the exact four-part release and blocks store warnings", async () => {
  const { calls, run } = mock(live, uploaded, { state: "PENDING_REVIEW" });
  assert.match(await run(), /PENDING_REVIEW/);
  assert.ok(calls[1].url.endsWith("/upload/v2/publishers/publisher-id/items/nfohialalajdfcdgfafknbeagcdojmpn:upload"));
  assert.equal(calls[1].body, zip);
  assert.deepEqual(JSON.parse(calls[2].body), { publishType: "DEFAULT_PUBLISH", blockOnWarnings: true });
});

test("older, equal and superseded releases never upload", async () => {
  for (const candidate of ["0.4.4", "0.4.5", "0.4.5.0"]) {
    assert.match(await mock(live).run({ version: candidate }), /Skipped/);
  }
  assert.match(await mock({ publishedItemRevisionStatus: revision("PUBLISHED", "0.4.4", "0.4.6") }).run(), /Skipped/);
  assert.match(await mock(live).run({ isCurrent: () => false }), /superseded/);
});

test("defer while busy, submit on the next clear run and leave duplicates alone", async () => {
  for (const state of ["PENDING_REVIEW", "STAGED"]) {
    const busy = { ...live, submittedItemRevisionStatus: revision(state, version) };
    const { run, calls } = mock(busy, busy, live, uploaded, { state: "PUBLISHED" });
    assert.match(await run(), /Already submitted/);
    assert.match(await run({ version: "0.4.6" }), /Deferred/);
    assert.equal(calls.length, 2);
    assert.match(await run(), /PUBLISHED/);
  }
});

test("fail closed on unknown live versions, blocked listings and rejected releases", async () => {
  for (const status of [{}, { ...live, takenDown: true }, { ...live, lastAsyncUploadState: "IN_PROGRESS" },
    ...["REJECTED", "CANCELLED"].map(state => ({ ...live, submittedItemRevisionStatus: revision(state, version) }))]) {
    const { run, calls } = mock(status);
    await assert.rejects(run());
    assert.equal(calls.length, 1);
  }
});

test("never publish failed, unconfirmed or mismatched uploads", async () => {
  for (const result of [{ uploadState: "FAILED" }, { uploadState: "IN_PROGRESS" },
    { uploadState: "SUCCEEDED" }, { ...uploaded, crxVersion: "0.4.3" }]) {
    const { run, calls } = mock(live, result);
    await assert.rejects(run(), /Upload did not confirm/);
    assert.equal(calls.length, 2);
  }
});

test("report store errors without leaking credentials", async () => {
  const { run } = mock(live, uploaded, Response.json({ error: { message: "Invalid draft secret" } }, { status: 400 }));
  await assert.rejects(run(), /publish failed .*400.*Invalid draft \[redacted\]/);
});
