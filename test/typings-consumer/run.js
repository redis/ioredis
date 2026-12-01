"use strict";

/**
 * Compile a packed ioredis tarball the way a downstream TypeScript consumer
 * would: npm pack, install the tarball + typescript + @types/node (no
 * @types/redis-errors of our own), then tsc with strict and skipLibCheck
 * disabled. In-repo `tsd` cannot catch this leak: the repo already has
 * @types/redis-errors installed for its own build.
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const fixtureDir = __dirname;
const repoRoot = path.resolve(fixtureDir, "../..");

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    stdio: "inherit",
    encoding: "utf8",
    ...options,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
  return result;
}

function runCaptured(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    ...options,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    if (result.stdout) {
      process.stdout.write(result.stdout);
    }
    if (result.stderr) {
      process.stderr.write(result.stderr);
    }
    process.exit(result.status ?? 1);
  }
  return result;
}

run("npm", ["run", "build"], { cwd: repoRoot });

const tmpDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "ioredis-typings-consumer-")
);
const tarballDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "ioredis-typings-pack-")
);

function cleanup() {
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.rmSync(tarballDir, { recursive: true, force: true });
}

process.on("exit", cleanup);

const pack = runCaptured(
  "npm",
  ["pack", "--json", "--pack-destination", tarballDir],
  { cwd: repoRoot }
);
const packInfo = JSON.parse(pack.stdout);
const tarballName = Array.isArray(packInfo)
  ? packInfo[0].filename
  : packInfo.filename;
const tarballPath = path.join(tarballDir, path.basename(tarballName));

fs.copyFileSync(
  path.join(fixtureDir, "index.ts"),
  path.join(tmpDir, "index.ts")
);
fs.copyFileSync(
  path.join(fixtureDir, "tsconfig.json"),
  path.join(tmpDir, "tsconfig.json")
);
fs.writeFileSync(
  path.join(tmpDir, "package.json"),
  JSON.stringify(
    {
      name: "ioredis-typings-consumer",
      private: true,
      type: "module",
    },
    null,
    2
  ) + "\n"
);

const typescriptPath = path.join(repoRoot, "node_modules", "typescript");
const typesNodePath = path.join(repoRoot, "node_modules", "@types", "node");
// @types/node is a consumer-side dep (README already tells TypeScript users
// to install it). Do not install @types/redis-errors here; that is the leak
// this test is meant to catch.
run(
  "npm",
  ["install", "--omit=dev", tarballPath, typescriptPath, typesNodePath],
  { cwd: tmpDir }
);

const tsc = path.join(tmpDir, "node_modules", "typescript", "bin", "tsc");
run(process.execPath, [tsc, "--pretty", "false"], { cwd: tmpDir });
