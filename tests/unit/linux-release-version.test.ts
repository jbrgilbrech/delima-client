import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, describe, expect, it } from "vitest";

const script = resolve("scripts/sync-desktop-release-version.mjs");
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "delima-release-"));
  directories.push(directory);
  mkdirSync(join(directory, "src-tauri"));
  writeFileSync(join(directory, "package.json"), '{"name":"delima","version":"0.1.0"}\n');
  writeFileSync(join(directory, "src-tauri", "tauri.conf.json"), '{"productName":"Delima","version":"0.1.0"}\n');
  writeFileSync(join(directory, "src-tauri", "Cargo.toml"), '[package]\nname = "delima-desktop"\nversion = "0.1.0"\n');
  return directory;
}

function run(directory: string, tag: string, version = "") {
  return spawnSync(process.execPath, [script], {
    cwd: directory,
    env: { ...process.env, RELEASE_TAG: tag, RELEASE_VERSION: version },
    encoding: "utf8",
  });
}

describe("Linux release version sync", () => {
  it("uses a version tag or a supplied version for a named release", () => {
    const directory = fixture();
    expect(run(directory, "v0.3.0").status).toBe(0);
    expect(JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).version).toBe("0.3.0");
    expect(JSON.parse(readFileSync(join(directory, "src-tauri", "tauri.conf.json"), "utf8")).version).toBe("0.3.0");
    expect(readFileSync(join(directory, "src-tauri", "Cargo.toml"), "utf8")).toContain('version = "0.3.0"');
    expect(run(directory, "nightly-desktop", "0.3.1-beta.1").status).toBe(0);
    expect(JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).version).toBe("0.3.1-beta.1");
  });

  it("rejects non-version tags without a valid version before changing files", () => {
    const directory = fixture();
    const before = readFileSync(join(directory, "package.json"), "utf8");
    expect(run(directory, "nightly-desktop", "invalid").status).not.toBe(0);
    expect(readFileSync(join(directory, "package.json"), "utf8")).toBe(before);
  });
});
