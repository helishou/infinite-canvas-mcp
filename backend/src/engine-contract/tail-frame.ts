import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { mediaToolPath } from "./media-tools.js";

const execFileAsync = promisify(execFile);
const scale = "scale='if(gt(iw,ih),min(768,iw),-2)':'if(gt(iw,ih),-2,min(768,ih))'";

/** Last decoded picture, in presentation order. Never infer its timestamp from duration or FPS. */
export async function extractLastVideoFrame(videoPath: string): Promise<Buffer> {
    const dir = await mkdtemp(path.join(tmpdir(), "h3-tail-"));
    const target = path.join(dir, "tail.png");
    try {
        for (const seek of [["-sseof", "-1"], []]) {
            // Seeking is only an optimization. image2 overwrites a single private PNG up to EOF;
            // passthrough preserves the actual VFR pictures. Do not buffer or reverse the clip.
            try {
                await execFileAsync(mediaToolPath("ffmpeg"), [
                    "-nostdin", "-hide_banner", "-loglevel", "error", "-xerror", "-y",
                    "-protocol_whitelist", "file", "-threads:v", "1", ...seek,
                    "-i", videoPath, "-map", "0:V:0", "-map_metadata", "-1", "-filter_threads", "1", "-vf", scale, "-vsync", "0",
                    "-threads:v", "1", "-c:v", "png", "-f", "image2", "-update", "1", target,
                ], { windowsHide: true });
            } catch (error) {
                const detail = (error as { stderr?: string }).stderr?.trim().slice(-1024) || (error as NodeJS.ErrnoException).code;
                throw new Error(`截取尾帧失败: ${detail || "ffmpeg 解码失败"}`, { cause: error });
            }
            try {
                const png = await readFile(target);
                if (png.length) return png;
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
                // A long audio tail, sparse VFR stream, or inaccurate duration can put the
                // seek past the final video sample. No output: decode this stream from the start.
            }
        }
        throw new Error("截取尾帧失败: 视频流没有可解码的画面");
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}
