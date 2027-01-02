import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { listFolderProjects } from "./folder-catalog.js";

test("listFolderProjects reads one-level manifests from the fixed root without writing", t => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "folder-catalog-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const put = (rel: string, value: unknown) => {
        const file = path.join(root, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
    };
    put("乙剧/project.json", { id: "b", title: "乙剧", formatVersion: 2, episodes: ["e1", "e2"] });
    put("甲剧/project.json", { id: "a", title: "甲剧", formatVersion: 1, episodes: ["e1"] });
    put("无清单/readme.md", "ignore");
    put("坏清单/project.json", "{bad json");
    put("nested/子剧/project.json", { id: "nested", title: "不应递归", episodes: [] });

    const rows = listFolderProjects(root);
    assert.deepEqual(rows.map(row => row.title), ["甲剧", "乙剧"]);
    assert.equal(rows[1].episodeCount, 2);
    assert.equal(rows[1].directory, path.join(root, "乙剧"));
    assert.equal(listFolderProjects(path.join(root, "missing")).length, 0);
});
