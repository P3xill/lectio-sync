import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const archive = "artifacts/lectio-sync-chrome.zip";
const extensionId = "nfohialalajdfcdgfafknbeagcdojmpn";

// Chrome compares up to four unsigned 16-bit components with trailing zeros.
export function versionKey(version) {
  if (typeof version !== "string" || !/^(?:0|[1-9]\d{0,4})(?:\.(?:0|[1-9]\d{0,4})){0,3}$/.test(version)) {
    throw new Error("Invalid Chrome version");
  }
  const parts = version.split(".").map(Number);
  if (!parts.some(Boolean) || parts.some(n => n > 65535)) throw new Error("Invalid Chrome version");
  while (parts.length < 4) parts.push(0);
  return parts.reduce((value, part) => value * 65536n + BigInt(part), 0n);
}

export async function checkArchive() {
  const { GOOGLE_OAUTH_CLIENT_ID: chrome, GOOGLE_BRAVE_OAUTH_CLIENT_ID: brave } = process.env;
  const valid = id => /^\d{6,}-[a-z0-9_-]+\.apps\.googleusercontent\.com$/iu.test(id);
  if (!valid(chrome) || !valid(brave) || chrome === brave) throw new Error("Expected distinct Chrome and Brave OAuth client IDs.");
  const source = JSON.parse(await readFile("manifests/manifest.chrome.json", "utf8"));
  versionKey(source.version);
  execFileSync("unzip", ["-tq", archive]);
  const entry = name => execFileSync("unzip", ["-p", archive, name], { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
  const manifest = JSON.parse(entry("manifest.json"));
  if (manifest.version !== source.version || manifest.oauth2?.client_id !== chrome ||
      !entry("background.js").includes(JSON.stringify(brave))) {
    throw new Error("Chrome ZIP version or OAuth configuration does not match the release.");
  }
  return manifest.version;
}

export async function publish({ publisher, token, version, zip, request = fetch, isCurrent }) {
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
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      const message = String(data?.error?.message ?? "Check the Chrome Web Store dashboard.")
        .replaceAll(token, "[redacted]").replace(/[\r\n]/g, " ").slice(0, 500);
      throw new Error(`${method} failed (HTTP ${response.status}): ${message}`);
    }
    return response.json();
  }

  const target = versionKey(version);
  const status = await api("fetchStatus");
  if (status.takenDown) throw new Error("Listing taken down. Check the dashboard.");
  const live = status.publishedItemRevisionStatus?.distributionChannels;
  if (!live?.length) throw new Error("Cannot verify the current public version.");
  const versions = live.map(channel => versionKey(channel.crxVersion));
  if (versions.some(key => key >= target)) return `Skipped ${version}: same or newer version already published.`;

  const submitted = status.submittedItemRevisionStatus;
  if (["PENDING_REVIEW", "STAGED"].includes(submitted?.state)) {
    if (submitted.distributionChannels?.some(channel => versionKey(channel.crxVersion) === target)) {
      return `Already submitted ${version}: ${submitted.state}. Check the dashboard for staged releases.`;
    }
    return `Deferred ${version}: existing submission is ${submitted.state}. No upload attempted.`;
  }
  if (submitted?.distributionChannels?.some(channel => versionKey(channel.crxVersion) >= target)) {
    throw new Error("This version was already submitted. Check the dashboard and bump the manifest version.");
  }
  if (status.lastAsyncUploadState === "IN_PROGRESS") throw new Error("Another upload is in progress.");
  if (!await isCurrent()) return "Skipped superseded commit before upload.";
  const upload = await api("upload", zip, "application/zip");
  const state = upload.uploadState;
  // An asynchronous status is item-wide and cannot confirm the uploaded version.
  if (state !== "SUCCEEDED" || upload.crxVersion !== version) {
    throw new Error(`Upload did not confirm the expected package (${state}). Inspect the draft in the dashboard.`);
  }
  const result = await api("publish", JSON.stringify({ publishType: "DEFAULT_PUBLISH", blockOnWarnings: true }), "application/json");
  if (!["PENDING_REVIEW", "PUBLISHED"].includes(result.state)) throw new Error(`Unexpected submission state: ${result.state}`);
  return `Lectio Sync ${version}: ${result.state}`;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const version = await checkArchive();
  if (process.argv[2] === "check") console.log(`Verified Chrome ZIP ${version}`);
  else if (process.argv[2] === "publish") {
    console.log(await publish({
      publisher: process.env.CWS_PUBLISHER_ID,
      token: process.env.CWS_TOKEN,
      version,
      isCurrent: () => {
        const head = execFileSync("gh", ["api", `repos/${process.env.GITHUB_REPOSITORY}/commits/main`, "--jq", ".sha"], {
          encoding: "utf8", env: { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN }
        }).trim();
        return head === process.env.GITHUB_SHA;
      },
      zip: await readFile(archive)
    }));
  } else throw new Error("Expected check or publish");
}
