import { test } from "node:test";
import assert from "node:assert/strict";
import { publish, releaseVersion } from "../scripts/chrome-release.mjs";

const version = "0.4.4.40";
const zip = Buffer.from("test");
function mock(...responses) {
  const calls = [];
  const run = () => publish({
    publisher: "publisher-id", token: "test", version, zip, wait: async () => {},
    request: async (url, options) => {
      calls.push({ url, ...options });
      const response = responses.shift();
      assert.ok(response);
      return Response.json(response);
    }
  });
  return { calls, run };
}

test("build numbers are valid Chrome version components", () => {
  assert.equal(releaseVersion("0.4.4", "40"), version);
  for (const n of ["0", "xyz", "65536"]) assert.throws(() => releaseVersion("0.4.4", n));
  assert.throws(() => releaseVersion(version, "41"));
});

test("uploads the ZIP and requests publication after approval", async () => {
  const { calls, run } = mock({}, { uploadState: "SUCCEEDED", crxVersion: version }, { state: "PENDING_REVIEW" });
  assert.match(await run(), /PENDING_REVIEW/);
  assert.match(calls[1].url, /\/upload\/v2\/publishers\/publisher-id\/items\/nfohialalajdfcdgfafknbeagcdojmpn:upload$/);
  assert.equal(calls[1].body, zip);
  assert.deepEqual(JSON.parse(calls[2].body), { publishType: "DEFAULT_PUBLISH" });
});

test("waits for asynchronous uploads", async () => {
  const { run } = mock({}, { uploadState: "IN_PROGRESS" }, { lastAsyncUploadState: "SUCCEEDED" }, { state: "PUBLISHED" });
  assert.match(await run(), /PUBLISHED/);
});

test("never publishes failed or mismatched uploads", async () => {
  for (const result of [{ uploadState: "FAILED" }, { uploadState: "SUCCEEDED", crxVersion: "0.4.3" }]) {
    const { run, calls } = mock({}, result);
    await assert.rejects(run, /Upload did not confirm/);
    assert.equal(calls.length, 2);
  }
});

test("does not overwrite pending reviews or resubmit the same release", async () => {
  const revision = { state: "PENDING_REVIEW", distributionChannels: [{ crxVersion: version }] };
  const duplicate = mock({ submittedItemRevisionStatus: revision });
  assert.match(await duplicate.run(), /already/);
  const pending = mock({ submittedItemRevisionStatus: { state: "PENDING_REVIEW" } });
  await assert.rejects(pending.run, /Another submission/);
  assert.equal(pending.calls.length, 1);
});
