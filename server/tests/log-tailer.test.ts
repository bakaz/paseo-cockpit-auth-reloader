import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdir, open, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { localDay, LogTailer } from "../log-tailer";
import { temporaryHome } from "./fixtures";

async function fixture(t: TestContext) {
  const home = await temporaryHome(t);
  const directory = join(home, "logs");
  const date = new Date(2026, 11, 31, 23, 59, 58);
  const path = () => join(directory, "app.log." + localDay(date));
  const lines: string[] = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  const options = {
    directory, signal: controller.signal, now: () => date, onLine: (s: string) => lines.push(s),
    chunkSize: 2,
  };
  return { options, controller, date, path, lines, tail: new LogTailer(options) };
}

test("seek EOF once, split multibyte UTF-8 and CRLF across blocks and polls, no re-entry", async t => {
  const { options, controller, tail, lines, path } = await fixture(t);
  await mkdir(options.directory);
  await writeFile(path(), "history\n");
  await tail.start();
  const bytes = Buffer.from("自动切号成功\r\nnext\ntrailing");
  await appendFile(path(), bytes.subarray(0, 1));
  const reading = tail.poll();
  assert.equal(tail.poll(), reading);
  await reading;
  assert.deepEqual(lines, []);
  await appendFile(path(), bytes.subarray(1));
  await tail.poll();
  assert.deepEqual(lines, ["自动切号成功", "next"]);
  await appendFile(path(), " text\n");
  await tail.poll();
  await tail.poll();
  assert.deepEqual(lines, ["自动切号成功", "next", "trailing text"]);
  controller.abort();
  await appendFile(path(), "ignored\n");
  await tail.poll();
  assert.equal(lines.length, 3);
});

test("drain previous local day then read new year from zero without joining fragments", async t => {
  const { options, tail, date, path, lines } = await fixture(t);
  await mkdir(options.directory);
  assert.equal(localDay(date), "2026-12-31");
  await writeFile(path(), "old\n");
  await tail.poll();
  await appendFile(path(), "late\nhalf");
  date.setSeconds(date.getSeconds() + 3);
  assert.equal(localDay(date), "2027-01-01");
  await writeFile(path(), "early\nsoon\n");
  await tail.poll();
  assert.deepEqual(lines, ["late", "early", "soon"]);
});

test("truncate and replace, including a replacement larger than the previous offset", async t => {
  const { options, tail, path, lines } = await fixture(t);
  await mkdir(options.directory);
  await writeFile(path(), "historical line\n");
  await tail.poll();
  await appendFile(path(), "partial");
  await tail.poll();
  await writeFile(path(), "new\n");
  await tail.poll();
  await writeFile(path() + ".next", "replacement\n");
  await rename(path() + ".next", path());
  await tail.poll();
  assert.deepEqual(lines, ["new", "replacement"]);
});

test("missing folder/file and EBUSY do not advance cursor or crash polling", async t => {
  const { options, path, lines } = await fixture(t);
  let busy = false;
  const tail = new LogTailer({
    ...options,
    openFile: async (...args) => {
      if (busy) throw Object.assign(new Error(), { code: "EBUSY" });
      assert.equal(args[1], "r");
      return open(...args);
    },
  });
  await tail.poll();
  await mkdir(options.directory);
  await tail.poll();
  await writeFile(path(), "first\n");
  await tail.poll();
  busy = true;
  await appendFile(path(), "later\n");
  await tail.poll();
  assert.deepEqual(lines, ["first"]);
  busy = false;
  await tail.poll();
  assert.deepEqual(lines, ["first", "later"]);
});

test("busy startup still skips history, and abort during a read stops delivery", async t => {
  const { options, controller, path, lines } = await fixture(t);
  let tries = 0;
  const tail = new LogTailer({
    ...options,
    openFile: async (...args) => {
      if (!tries++) throw Object.assign(new Error(), { code: "EBUSY" });
      return open(...args);
    },
    onLine: line => { lines.push(line); controller.abort(); },
  });
  await mkdir(options.directory);
  await writeFile(path(), "past\n");
  await tail.poll();
  await tail.poll();
  await appendFile(path(), "only\nignored\n");
  await tail.poll();
  assert.deepEqual(lines, ["only"]);
});

test("a transient missing path with the same underlying file does not replay history", async t => {
  const { options, tail, path, lines } = await fixture(t);
  await mkdir(options.directory);
  await writeFile(path(), "historical\n");
  await tail.poll();
  await rename(path(), path() + ".away");
  await tail.poll();
  await rename(path() + ".away", path());
  await appendFile(path(), "fresh\n");
  await tail.poll();
  assert.deepEqual(lines, ["fresh"]);
});

// Model the Beijing calendar independently of the machine that runs the suite.
function beijing(iso: string) {
  const date = new Date(iso);
  const local = new Date(date.getTime() + 8 * 3_600_000);
  date.getFullYear = () => local.getUTCFullYear();
  date.getMonth = () => local.getUTCMonth();
  date.getDate = () => local.getUTCDate();
  return date;
}

test("UTC writer stays visible after local midnight and rolls once at 08:00 Beijing", async t => {
  const { options, lines } = await fixture(t);
  const old = join(options.directory, "app.log.2026-12-17");
  const next = join(options.directory, "app.log.2026-12-18");
  await mkdir(options.directory);
  await writeFile(old, "history\n");
  let now = beijing("2026-12-17T23:59:58+08:00");
  const tail = new LogTailer({ ...options, now: () => now });
  await tail.poll();
  now = beijing("2026-12-18T00:00:02+08:00");
  await tail.poll();
  now = beijing("2026-12-18T00:21:46+08:00");
  await appendFile(old, "[AutoSwitch][Codex] 自动切号完成\n");
  await tail.poll();
  assert.deepEqual(lines, ["[AutoSwitch][Codex] 自动切号完成"]);
  await appendFile(old, "last\nunfinished");
  await writeFile(next, "first\n");
  now = beijing("2026-12-18T08:00:01+08:00");
  await tail.poll();
  await tail.poll();
  assert.deepEqual(lines, ["[AutoSwitch][Codex] 自动切号完成", "last", "first"]);
});

test("starting inside the date gap skips both histories and keeps fragments separate", async t => {
  const { options, lines } = await fixture(t);
  await mkdir(options.directory);
  const utc = join(options.directory, "app.log.2026-12-31");
  const local = join(options.directory, "app.log.2027-01-01");
  const tail = new LogTailer({ ...options, now: () => beijing("2027-01-01T01:00:00+08:00") });
  await writeFile(utc, "history UTC\n");
  await writeFile(local, "history local\n");
  await tail.poll();
  await appendFile(utc, "UTC ");
  await appendFile(local, "local ");
  await tail.poll();
  await appendFile(utc, "end\n");
  await appendFile(local, "end\n");
  await tail.poll();
  assert.deepEqual(lines.sort(), ["UTC end", "local end"]);
});
