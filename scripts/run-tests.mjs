#!/usr/bin/env node
import { execFileSync } from "child_process";
import fs from "fs";
import path from "path";
import { fileURLToPath, pathToFileURL } from "url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(rootDir, ".tmp-test");

fs.rmSync(outDir, { recursive: true, force: true });

try {
  const tscBin = path.join(
    rootDir,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "tsc.cmd" : "tsc"
  );
  execFileSync(tscBin, ["-p", "tsconfig.test.json"], {
    cwd: rootDir,
    stdio: "inherit",
  });

  fs.writeFileSync(
    path.join(outDir, "package.json"),
    JSON.stringify({ type: "module" })
  );

  const testDir = path.join(outDir, "tests");
  const testFiles = fs
    .readdirSync(testDir)
    .filter((f) => f.endsWith(".test.js"))
    .map((f) => path.join(testDir, f));

  const loaderUrl = pathToFileURL(
    path.join(rootDir, "tests", "esm-loader.mjs")
  ).href;

  execFileSync(
    process.execPath,
    [
      "--import",
      `data:text/javascript,import { register } from "node:module"; register(${JSON.stringify(loaderUrl)});`,
      "--test",
      ...testFiles,
    ],
    {
      cwd: rootDir,
      stdio: "inherit",
    }
  );
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
