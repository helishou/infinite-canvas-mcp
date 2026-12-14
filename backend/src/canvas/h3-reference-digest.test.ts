import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { archivedMediaDigest } from "./archived-media-digest.js";

test("计划身份复用归档摘要，不在同步预检里重读文件内容", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "h3-ref-digest-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "reference.mp4");
    const content = "not the archived bytes";
    fs.writeFileSync(file, content);
    const archived = "a".repeat(64);
    // 即使文件内容与归档摘要不同，也只使用入库时算好的摘要；真实字节在提交前另行异步核验。
    assert.equal(archivedMediaDigest({ filePath: file, sha256: archived }), archived);
    assert.equal(archivedMediaDigest(null), null);
    assert.equal(archivedMediaDigest({ filePath: path.join(dir, "missing.mp4"), sha256: archived }), null);
    // 旧记录缺摘要时才回退重算，保持既有语义。
    const fallback = createHash("sha256").update(content).digest("hex");
    assert.equal(archivedMediaDigest({ filePath: file, sha256: null }), fallback);
    assert.equal(archivedMediaDigest({ filePath: file }), fallback);
});
