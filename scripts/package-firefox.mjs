import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { extensionFiles, writeArchive } from "./package-files.mjs";

const background = await readFile(resolve("dist/firefox/background.js"), "utf8");
if (
  background.includes("REPLACE_WITH_FIREFOX_DESKTOP_OAUTH_CLIENT_ID")
  || background.includes("REPLACE_WITH_FIREFOX_DESKTOP_OAUTH_CLIENT_SECRET")
) {
  throw new Error("Set the Firefox Desktop OAuth client ID and issued client secret before packaging. See README.md.");
}

const directory = resolve("dist/firefox");
await writeArchive("firefox", directory, extensionFiles(directory));
