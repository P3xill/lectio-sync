import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { clientIdPattern, target } from "./build-config.mjs";

const templatePath = resolve(`manifests/manifest.${target}.json`);
const outputPath = resolve(`dist/${target}/manifest.json`);
let manifest = await readFile(templatePath, "utf8");

if (target === "chrome") {
  const clientId = process.env.GOOGLE_OAUTH_CLIENT_ID ??
    "REPLACE_WITH_CHROME_EXTENSION_OAUTH_CLIENT_ID.apps.googleusercontent.com";
  if (
    process.env.GOOGLE_OAUTH_CLIENT_ID !== undefined
    && !clientIdPattern.test(clientId)
  ) {
    throw new Error("GOOGLE_OAUTH_CLIENT_ID must be a valid Google Chrome Extension OAuth client ID.");
  }
  manifest = manifest.replaceAll("__GOOGLE_OAUTH_CLIENT_ID__", clientId);
}

await writeFile(outputPath, `${manifest.trim()}\n`, { mode: 0o644 });
