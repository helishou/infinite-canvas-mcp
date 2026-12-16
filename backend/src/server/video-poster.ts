import { execFile } from "node:child_process";
import { mediaToolPath } from "../engine-contract/media-tools.js";

const MAX_ACTIVE = 2;
const MAX_WAITING = 32;
const MAX_CACHED = 256;

/** Quantized integer milliseconds keep equivalent URLs on the same decoder/cache entry. */
export function videoPosterTime(value: unknown): number | undefined {
  if (value === undefined) return 0;
  if (typeof value !== "string" || !/^\d{1,8}$/.test(value)) return undefined;
  const milliseconds = Number(value);
  return milliseconds <= 86_400_000 ? milliseconds : undefined;
}

export function extractVideoPoster(filePath: string, milliseconds = 0): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    execFile(mediaToolPath("ffmpeg"), [
      "-nostdin", "-hide_banner", "-loglevel", "error",
      "-protocol_whitelist", "file",
      "-format_whitelist", "mov,matroska,avi,mpegts,mpeg,ogg,flv,asf",
      "-threads", "1", ...(milliseconds ? ["-ss", (milliseconds / 1000).toFixed(3)] : []), "-i", filePath, "-map", "0:V:0", "-frames:v", "1",
      "-filter_threads", "1", "-vf", "scale=w='min(384,iw)':h='min(384,ih)':force_original_aspect_ratio=decrease",
      "-an", "-c:v", "libwebp", "-quality", "76", "-f", "image2pipe", "pipe:1",
    ], { encoding: "buffer", timeout: 6_000, maxBuffer: 512 * 1024, windowsHide: true, killSignal: "SIGKILL" }, (error, stdout) => {
      if (error || stdout.length === 0) return reject(error ?? new Error("No video frame found"));
      resolve(stdout);
    });
  });
}

/** Per-server cache. A viewport can spill into a short queue, never into unbounded decoders. */
export function createVideoPosterCache(extract = extractVideoPoster) {
  const cache = new Map<string, Buffer>();
  const pending = new Map<string, Promise<Buffer>>();
  const queue: Array<() => void> = [];
  let active = 0;
  function next() {
    while (active < MAX_ACTIVE && queue.length) queue.shift()?.();
  }
  return {
    get(key: string, filePath: string, milliseconds = 0): Promise<Buffer> {
      const hit = cache.get(key);
      if (hit) {
        cache.delete(key);
        cache.set(key, hit);
        return Promise.resolve(hit);
      }
      const existing = pending.get(key);
      if (existing) return existing;
      if (queue.length >= MAX_WAITING) return Promise.reject(new Error("Video poster queue is full"));
      const result = new Promise<Buffer>((resolve, reject) => {
        queue.push(() => {
          active++;
          void Promise.resolve().then(() => extract(filePath, milliseconds)).then((image) => {
            const oldest = cache.keys().next().value;
            if (cache.size >= MAX_CACHED && oldest !== undefined) cache.delete(oldest);
            cache.set(key, image);
            resolve(image);
          }, reject).finally(() => {
            pending.delete(key);
            active--;
            next();
          });
        });
      });
      pending.set(key, result);
      next();
      return result;
    },
  };
}
