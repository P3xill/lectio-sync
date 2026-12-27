import { writeArchive } from "./package-files.mjs";

const sourcePaths = [
  "LICENSE",
  "PRIVACY.md",
  "SECURITY.md",
  "PERFORMANCE.md",
  "README.md",
  "manifests",
  "package-lock.json",
  "package.json",
  "public",
  "scripts",
  "safari-native",
  "tests",
  "src",
  "tsconfig.json",
  "vite.config.ts"
];

await writeArchive("firefox-source", ".", [
  ...sourcePaths, "-x", "*.DS_Store", "*.map", "artifacts/*", "dist/*", "node_modules/*"
]);
