import { readFile, writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

const manifestPath = "dist/chrome/manifest.json";
const extensionId = "nfohialalajdfcdgfafknbeagcdojmpn";

export function releaseVersion(base, run) {
  if (!/^\d+\.\d+\.\d+$/.test(base) || !/^[1-9]\d*$/.test(run) || Number(run) > 65535) {
    throw new Error("Expected a three-part manifest version and a CI run number from 1 to 65535.");
  }
  return `${base}.${run}`;
}

export async function publish({ publisher, token, version, zip, request = fetch, wait = sleep }) {
  if (!token || !publisher || !/^[\w-]+$/.test(publisher)) throw new Error("Missing or invalid Web Store configuration.");
  const item = `v2/publishers/${publisher}/items/${extensionId}`;
  async function api(method, body, type) {
    const path = method === "upload" ? "upload/" : "";
    const response = await request(`https://chromewebstore.googleapis.com/${path}${item}:${method}`, {
      method: body ? "POST" : "GET",
      headers: { Authorization: `Bearer ${token}`, ...(type && { "Content-Type": type }) },
      body,
      signal: AbortSignal.timeout(60000)
    });
    if (!response.ok) throw new Error(`${method} failed (HTTP ${response.status}). Check the Chrome Web Store dashboard.`);
    return response.json();
  }

  const status = await api("fetchStatus");
  const submitted = status.submittedItemRevisionStatus;
  const live = status.publishedItemRevisionStatus;
  const matches = revision => revision?.distributionChannels?.some(channel => channel.crxVersion === version);
  if (matches(live) || (matches(submitted) && submitted.state === "PENDING_REVIEW")) {
    return `${version} already published or under review.`;
  }
  if (["PENDING_REVIEW", "STAGED"].includes(submitted?.state)) {
    throw new Error("Another submission is pending. Re-run the latest main workflow once it clears.");
  }
  const upload = await api("upload", zip, "application/zip");
  let state = upload.uploadState;
  for (let attempt = 0; state === "IN_PROGRESS" && attempt < 30; attempt++) {
    await wait(5000);
    state = (await api("fetchStatus")).lastAsyncUploadState;
  }
  if (state !== "SUCCEEDED" || (upload.crxVersion && upload.crxVersion !== version)) {
    throw new Error(`Upload did not confirm the expected package (${state}).`);
  }
  const result = await api("publish", JSON.stringify({ publishType: "DEFAULT_PUBLISH" }), "application/json");
  if (!["PENDING_REVIEW", "PUBLISHED"].includes(result.state)) throw new Error(`Unexpected submission state: ${result.state}`);
  return `Lectio Sync ${version}: ${result.state}`;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (process.argv[2] === "version") {
    manifest.version = releaseVersion(manifest.version, process.env.GITHUB_RUN_NUMBER);
    await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
    console.log(manifest.version);
  } else if (process.argv[2] === "publish") {
    console.log(await publish({
      publisher: process.env.CWS_PUBLISHER_ID,
      token: process.env.CWS_TOKEN,
      version: manifest.version,
      zip: await readFile("artifacts/lectio-sync-chrome.zip")
    }));
  } else throw new Error("Expected version or publish");
}
