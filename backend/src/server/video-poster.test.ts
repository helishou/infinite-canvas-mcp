import assert from "node:assert/strict";
import express from "express";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import type { Stores } from "../stores/types.js";
import type { BackendEventBus } from "../events.js";
import { mediaToolPath } from "../engine-contract/media-tools.js";
import { registerMediaFileHttpRoutes } from "./media-file-http-routes.js";
import { createVideoPosterCache } from "./video-poster.js";

test("coalesces concurrent posters, limits decoder concurrency, caches success and retries errors", async () => {
  let active = 0, peak = 0, attempts = 0;
  const gate = Promise.withResolvers<void>();
  const cache = createVideoPosterCache(async (name) => {
    attempts++;
    if (name === "broken") throw new Error("decode failed");
    peak = Math.max(peak, ++active);
    await gate.promise;
    active--;
    return Buffer.from(name);
  });
  const keys = Array.from({ length: 14 }, (_, n) => String(n));
  const work = keys.map(key => cache.get(key, key));
  assert.equal(cache.get("0", "0"), work[0]);
  await Promise.resolve();
  assert.equal(attempts, 2);
  gate.resolve();
  assert.deepEqual((await Promise.all(work)).map(b => b.toString()), keys);
  assert.equal(peak, 2);
  assert.equal((await cache.get("0", "replacement")).toString(), "0");
  assert.equal(attempts, 14);
  await assert.rejects(cache.get("bad", "broken"));
  assert.equal((await cache.get("bad", "fixed")).toString(), "fixed");
});

test("poster requests return a compact WebP; playback range and missing/corrupt media stay separate", async (t) => {
  const ffmpeg = mediaToolPath("ffmpeg");
  try { execFileSync(ffmpeg, ["-version"], { stdio: "ignore" }); }
  catch { t.skip("ffmpeg unavailable"); return; }
  const dir = await mkdtemp(join(tmpdir(), "ic-poster-"));
  const video = join(dir, "scene.mp4");
  const broken = join(dir, "broken.mp4");
  const render = (color: string) => execFileSync(ffmpeg, [
    "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=s=1280x720:r=24",
    "-vf", "hue=h=" + color, "-t", "2", "-threads", "1", "-c:v", "mpeg4", "-q:v", "3", video,
  ]);
  let server: ReturnType<ReturnType<typeof express>["listen"]> | undefined;
  try {
    render("0");
    await writeFile(broken, "not a video");
    const app = express();
    registerMediaFileHttpRoutes(app, {
      stores: { media: { meta(key: string) {
        return key === "plain" ? { filePath: broken, mimeType: "text/plain" }
          : key === "clip" || key === "broken" ? { filePath: key === "clip" ? video : broken, mimeType: "video/mp4" } : undefined;
      } } } as unknown as Pick<Stores, "media">,
      events: {} as BackendEventBus,
    });
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/media`;
    const requestPoster = () => fetch(base + "/clip?poster=1");
    const a = await requestPoster();
    assert.equal(a.status, 200);
    assert.equal(a.headers.get("content-type"), "image/webp");
    const image = Buffer.from(await a.arrayBuffer());
    const poster = await sharp(image).metadata();
    assert.deepEqual([poster.format, poster.width, poster.height], ["webp", 384, 216]);
    assert.deepEqual(Buffer.from(await (await requestPoster()).arrayBuffer()), image);
    const later = await fetch(base + "/clip?poster=1&at=1000");
    assert.equal(later.status, 200);
    const laterImage = Buffer.from(await later.arrayBuffer());
    assert.notDeepEqual(laterImage, image, "a later shot must not reuse the clip opener");
    assert.deepEqual(Buffer.from(await (await fetch(base + "/clip?poster=1&at=01000")).arrayBuffer()), laterImage);
    for (const query of ["at=-1", "at=1.5", "at=99999999", "at=1&at=2"]) {
      assert.equal((await fetch(base + "/clip?poster=1&" + query)).status, 400);
    }
    const original = await fetch(base + "/clip", { method: "HEAD" });
    assert.equal(original.headers.get("content-type"), "video/mp4");
    const originalBytes = Number(original.headers.get("content-length"));
    assert.ok(image.length < originalBytes / 10);
    console.log({ posterBytes: image.length, videoBytes: originalBytes });
    const range = await fetch(base + "/clip", { headers: { Range: "bytes=0-31" } });
    assert.equal(range.status, 206);
    assert.equal((await range.arrayBuffer()).byteLength, 32);
    render("90");
    assert.notDeepEqual(Buffer.from(await (await requestPoster()).arrayBuffer()), image);
    for (const name of ["missing", "broken", "plain"]) {
      const response = await fetch(base + "/" + name + "?poster=1");
      assert.equal(response.status, 404);
      assert.notEqual(response.headers.get("content-type"), "video/mp4");
    }
  } finally {
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server!.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  }
});
