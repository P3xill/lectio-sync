import { execFileSync } from "node:child_process";
import { readdirSync, statSync } from "node:fs";
import { mkdir, rename, rm } from "node:fs/promises";
import { resolve, sep } from "node:path";

export function extensionFiles(directory) {
  return readdirSync(directory, { recursive: true })
    .filter(path => !/\.(map|svg|DS_Store)$/.test(path) && statSync(resolve(directory, path)).isFile())
    .map(path => path.replaceAll(sep, "/"))
    .sort();
}

export async function writeArchive(name, cwd, inputs) {
  const archive = resolve("artifacts", `lectio-sync-${name}.zip`);
  const temporary = `${archive}.tmp`;
  await mkdir("artifacts", { recursive: true });
  await rm(temporary, { force: true });
  try {
    execFileSync("zip", ["-q", "-r", temporary, ...inputs], { cwd, stdio: "inherit" });
    await rename(temporary, archive);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}
