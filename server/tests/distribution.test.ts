import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { build } from "esbuild";
import { commands, messages } from "../../client/commands";

test("each entry bundles from source with only host modules and server built-ins", async () => {
  for (const client of [true, false]) {
    const result = await build({
      entryPoints: [client ? "index.client.tsx" : "index.server.ts"],
      platform: client ? "browser" : "node",
      format: "esm", bundle: true, packages: "external", metafile: true, write: false,
    });
    const host = ["@getpaseo/plugin", "zod"];
    if (client) host.push("@getpaseo/plugin/client", "@getpaseo/plugin/client/ui", "react", "react/jsx-runtime");
    for (const output of Object.values(result.metafile.outputs)) {
      for (const item of output.imports) {
        assert.ok(host.includes(item.path) || (!client && item.path.startsWith("node:")), item.path);
      }
    }
    assert.equal(result.outputFiles.length, 1);
    const files = Object.keys(result.metafile.inputs);
    assert.ok(files.every(name => !name.startsWith(client ? "server/" : "client/")));
    assert.ok(files.every(name => !name.includes("/tests/")));
  }
});

test("the command center and all settings have English and Simplified Chinese labels", () => {
  const english = messages.resources.en;
  const chinese = messages.resources["zh-CN"];
  assert.deepEqual(Object.keys(chinese).sort(), Object.keys(english).sort());
  for (const key of commands) assert.ok(messages.message(key));
  for (const label of Object.values(chinese)) assert.ok(typeof label === "string" && label.trim());
  for (const label of Object.values(english)) assert.doesNotMatch(label, /\p{Script=Han}/u);
});

test("release metadata, license and both marketplace overviews are consistent", async () => {
  const read = (path: string) => readFile(path, "utf8");
  const manifest = JSON.parse(await read("paseo-plugin.json"));
  const pkg = JSON.parse(await read("package.json"));
  const lock = JSON.parse(await read("package-lock.json"));
  assert.equal(pkg.version, lock.packages[""].version);
  assert.equal(pkg.name, "paseo-" + manifest.id);
  assert.equal(pkg.license, "SEE LICENSE IN LICENSE");
  assert.match(await read("LICENSE"), /SPDX-License-Identifier: LicenseRef-MITNC-1\.1/);
  assert.equal(manifest.name, messages.resources.en.title);
  assert.equal(manifest.translations["zh-CN"].name, messages.resources["zh-CN"].title);
  for (const file of ["OVERVIEW.md", "OVERVIEW.zh-CN.md"]) {
    const overview = await read(file);
    assert.doesNotMatch(overview, /paseo plugin add|npm i\b|npm install/i);
    assert.ok(overview.includes("~/.codex/auth.json"));
    if (file === "OVERVIEW.md") assert.doesNotMatch(overview, /\p{Script=Han}/u);
  }
});
