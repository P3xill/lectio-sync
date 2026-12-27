import { basename } from "node:path";
import { loadEnvFile } from "node:process";

try {
  loadEnvFile(".env");
} catch (error) {
  if (error?.code !== "ENOENT") throw error;
}

export const target = process.argv[2];
if (!["chrome", "firefox", "safari"].includes(target)) {
  throw new Error(`Usage: node scripts/${basename(process.argv[1])} <chrome|firefox|safari>`);
}

export const clientIdPattern = /^\d{6,}-[a-z0-9_-]+\.apps\.googleusercontent\.com$/iu;
