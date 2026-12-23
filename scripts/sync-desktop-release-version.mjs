import { readFileSync, writeFileSync } from "node:fs";

const tag = process.env.RELEASE_TAG ?? "";
const version = /^v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(tag)?.[1]
  ?? /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(process.env.RELEASE_VERSION ?? "")?.[1];
if (!version) throw new Error("Provide a release version such as 0.2.0.");

for (const path of ["package.json", "src-tauri/tauri.conf.json"]) {
  const data = JSON.parse(readFileSync(path, "utf8"));
  data.version = version;
  writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`);
}
const cargoPath = "src-tauri/Cargo.toml";
const cargo = readFileSync(cargoPath, "utf8");
const updated = cargo.replace(/^version\s*=\s*"[^"]+"/m, `version = "${version}"`);
if (updated === cargo && !cargo.includes(`version = "${version}"`)) throw new Error("Could not update desktop version.");
writeFileSync(cargoPath, updated);
