import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { build } from "esbuild";
import ts from "typescript";
import { commands, messages } from "../../client/commands";

// Paseo resolves import type declarations before bundling. esbuild drops them
// from its output, so checking only the bundle misses install-time failures.
test("a Git checkout requires no development packages, even for type-only imports", async () => {
  for (const entry of ["index.server.ts", "index.client.tsx"]) {
    const client = entry.endsWith("tsx");
    const allowed = new Set(["@getpaseo/plugin", "zod"]);
    if (client) {
      for (const name of ["@getpaseo/plugin/client", "@getpaseo/plugin/client/ui", "react"]) allowed.add(name);
    } else {
      allowed.add("@getpaseo/plugin/server");
    }
    const pending = new Set([entry]);
    for (const file of pending) {
      const source = await readFile(file, "utf8");
      for (const { fileName } of ts.preProcessFile(source, true, true).importedFiles) {
        if (fileName.startsWith(".")) {
          const path = join(dirname(file), fileName);
          const resolved = ts.sys.fileExists(path + ".ts") ? path + ".ts" : path + ".tsx";
          pending.add(resolved);
        } else {
          assert.ok(allowed.has(fileName) || (!client && fileName.startsWith("node:")),
            file + " imports a package unavailable to the host: " + fileName);
        }
      }
    }
    assert.ok(pending.size > 1);
  }
});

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
  assert.deepEqual(manifest.media, ["assets/settings-en.png"]);
  assert.ok(pkg.files.includes(manifest.media[0]));
  const image = await readFile(manifest.media[0]);
  assert.equal(image.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(manifest.translations["zh-CN"].name, messages.resources["zh-CN"].title);
  for (const file of ["OVERVIEW.md", "OVERVIEW.zh-CN.md"]) {
    const overview = await read(file);
    assert.doesNotMatch(overview, /paseo plugin add|npm i\b|npm install/i);
    assert.ok(overview.includes("~/.codex/auth.json"));
    if (file === "OVERVIEW.md") assert.doesNotMatch(overview, /\p{Script=Han}/u);
  }
});
