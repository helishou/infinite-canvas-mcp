import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { DATABASE_SCHEMA_VERSION, prepareDatabaseUpgrade } from "./database-upgrade.js";
import { BackendDatabase } from "./db.js";

function fixture(t: TestContext, version: number) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "canvas-upgrade-"));
    t.after(() => {
        if (!path.resolve(directory).startsWith(path.resolve(os.tmpdir()) + path.sep)) throw new Error("Invalid test cleanup directory");
        fs.rmSync(directory, { recursive: true, force: true });
    });
    const file = path.join(directory, "runtime.sqlite");
    const db = new DatabaseSync(file);
    db.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY); CREATE TABLE canvases (id TEXT PRIMARY KEY, content TEXT);");
    db.prepare("INSERT INTO schema_migrations VALUES (?)").run(version);
    db.prepare("INSERT INTO canvases VALUES ('p', 'user content')").run();
    db.close();
    return { file, directory };
}

test("newer schema is refused without modifying existing data or making a backup", (t) => {
    const { file, directory } = fixture(t, DATABASE_SCHEMA_VERSION + 1);
    const original = fs.readFileSync(file);
    assert.throws(() => prepareDatabaseUpgrade(file), /Refusing to modify existing data/);
    assert.deepEqual(fs.readFileSync(file), original);
    assert.deepEqual(fs.readdirSync(directory), ["runtime.sqlite"]);
});

test("older schema receives a verified snapshot including committed WAL data", (t) => {
    const { file } = fixture(t, DATABASE_SCHEMA_VERSION - 1);
    const writer = new DatabaseSync(file);
    try {
        writer.exec("PRAGMA journal_mode=WAL;");
        writer.prepare("INSERT INTO canvases VALUES ('wal', 'latest edit')").run();
        const backup = prepareDatabaseUpgrade(file);
        assert.ok(backup);
        const copy = new DatabaseSync(backup, { readOnly: true });
        try {
            assert.equal(copy.prepare("SELECT content FROM canvases WHERE id='wal'").get()?.content, "latest edit");
            assert.equal(copy.prepare("SELECT MAX(version) AS version FROM schema_migrations").get()?.version, DATABASE_SCHEMA_VERSION - 1);
        } finally { copy.close(); }
        const secondBackup = prepareDatabaseUpgrade(file);
        assert.notEqual(secondBackup, backup, "previous snapshots must never be overwritten");
    } finally { writer.close(); }
});

test("current schema and a fresh database do not create migration snapshots", (t) => {
    const { file, directory } = fixture(t, DATABASE_SCHEMA_VERSION);
    assert.equal(prepareDatabaseUpgrade(file), undefined);
    assert.equal(prepareDatabaseUpgrade(path.join(directory, "new.sqlite")), undefined);
    assert.equal(fs.readdirSync(directory).length, 1);
    assert.equal(prepareDatabaseUpgrade(":memory:"), undefined);
});

test("supported schema version matches the latest migration applied by BackendDatabase", () => {
    const db = new BackendDatabase(":memory:");
    try {
        const row = db.db.prepare("SELECT MAX(version) AS version FROM schema_migrations").get() as { version: number };
        assert.equal(row.version, DATABASE_SCHEMA_VERSION, "update DATABASE_SCHEMA_VERSION whenever a migration is added, and add a migration when it is raised");
    } finally {
        db.close();
    }
});

test("snapshot failure prevents migration and preserves source content", (t) => {
    const { file } = fixture(t, DATABASE_SCHEMA_VERSION - 1);
    const original = fs.readFileSync(file);
    const oldExec = DatabaseSync.prototype.exec;
    t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
        if (sql.startsWith("VACUUM INTO")) throw new Error("snapshot destination unavailable");
        return oldExec.call(this, sql);
    });
    assert.throws(() => prepareDatabaseUpgrade(file), /snapshot destination unavailable/);
    assert.deepEqual(fs.readFileSync(file), original);
});

test("repeated upgrade attempts keep a bounded number of verified snapshots", (t) => {
    const { file, directory } = fixture(t, DATABASE_SCHEMA_VERSION - 1);
    // 假的 mtime 全部取过去时间且单调递增：保留策略按 mtime 排序，这样顺序是确定的。
    const base = Date.now() - 60_000;
    const created: string[] = [];
    for (let attempt = 0; attempt < 4; attempt++) {
        const backup = prepareDatabaseUpgrade(file);
        assert.ok(backup, "an older schema must always get its own snapshot");
        fs.utimesSync(backup, new Date(base + attempt * 1_000), new Date(base + attempt * 1_000));
        created.push(path.basename(backup));
    }
    const snapshots = fs.readdirSync(directory).filter((name) => name.startsWith("runtime.sqlite.pre-schema-")).sort();
    assert.equal(snapshots.length, 2, "retention caps snapshots per purpose");
    assert.deepEqual(snapshots, created.slice(-2).sort());
    for (const name of snapshots) {
        const copy = new DatabaseSync(path.join(directory, name), { readOnly: true });
        try { assert.equal(copy.prepare("PRAGMA integrity_check").get()?.integrity_check, "ok"); } finally { copy.close(); }
    }
});

for (const version of [0, 13, 38, 50, 51]) test(`pre-baseline schema ${version} is refused before backup or writes`, t => {
    const { file, directory } = fixture(t, version);
    const bytes = fs.readFileSync(file);
    assert.throws(() => new BackendDatabase(file), /older databases must first be upgraded/);
    assert.deepEqual(fs.readFileSync(file), bytes);
    assert.deepEqual(fs.readdirSync(directory), ["runtime.sqlite"]);
});

test("schema 55 -> 56 adds cross-episode receipts transactionally after a verified backup", t => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"schema56-upgrade-"));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const file=path.join(dir,"runtime.sqlite"), fresh=new BackendDatabase(file);
    fresh.db.exec("DROP TABLE episode_structure_operations; DROP TABLE clip_media_inheritances; UPDATE schema_migrations SET version=55 WHERE version=56");
    fresh.db.prepare("INSERT INTO runtime_settings(key,value_json,updated_at) VALUES('preserve','42','now')").run();
    fresh.close();
    const current=new BackendDatabase(file);
    try {
        assert.equal(current.db.prepare("SELECT MAX(version) v FROM schema_migrations").get()?.v,56);
        assert.ok(current.db.prepare("SELECT 1 FROM sqlite_master WHERE name='clip_media_inheritances'").get());
        assert.ok(current.db.prepare("SELECT 1 FROM sqlite_master WHERE name='episode_structure_operations'").get());
        assert.equal(current.getSetting("preserve"),42);
        const snapshots=fs.readdirSync(dir).filter(file=>file.startsWith("runtime.sqlite.pre-schema-v55-to-v56"));
        assert.equal(snapshots.length,1);
        const copy=new DatabaseSync(path.join(dir,snapshots[0]),{readOnly:true});
        try { assert.equal(copy.prepare("PRAGMA integrity_check").get()?.integrity_check,"ok");
            assert.equal(copy.prepare("SELECT MAX(version) v FROM schema_migrations").get()?.v,55);
            assert.equal(copy.prepare("SELECT 1 FROM sqlite_master WHERE name='clip_media_inheritances'").get(),undefined);
        } finally {copy.close();}
    } finally {current.close();}
});

test("complete existing v56 database gets a verified snapshot before installing the admission fence, once", t=>{
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"folder-fence-upgrade-"));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const file=path.join(dir,"runtime.sqlite"), seed=new BackendDatabase(file);
    seed.db.exec("DROP TRIGGER folder_admission_closed_guard; DROP TRIGGER folder_admission_mark; DROP TABLE folder_execution_admissions;");
    seed.createTask("old-task","canvas-video",{prompt:"preserve me"},{});
    seed.updateTask("old-task",{status:"succeeded"});
    seed.close();
    const original=fs.readFileSync(file),oldExec=DatabaseSync.prototype.exec;
    const fail=t.mock.method(DatabaseSync.prototype,"exec",function(this:DatabaseSync,sql:string){
        if(sql.startsWith("VACUUM INTO"))throw Error("folder snapshot unavailable");
        return oldExec.call(this,sql);
    });
    assert.throws(()=>new BackendDatabase(file),/folder snapshot unavailable/);
    fail.mock.restore();
    assert.deepEqual(fs.readFileSync(file),original);
    const current=new BackendDatabase(file);
    try{
        assert.equal(current.db.prepare("SELECT MAX(version) v FROM schema_migrations").get()?.v,DATABASE_SCHEMA_VERSION);
        assert.equal(current.getTask("old-task")?.status,"succeeded");
        for(const name of ["folder_admission_closed_guard","folder_admission_mark"])
            assert.ok(current.db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?").get(name));
        const saved=fs.readdirSync(dir).filter(n=>n.startsWith("runtime.sqlite.pre-folder-admission-"));
        assert.equal(saved.length,1);
        const snapshot=new DatabaseSync(path.join(dir,saved[0]),{readOnly:true});
        try{
            assert.equal(snapshot.prepare("PRAGMA integrity_check").get()?.integrity_check,"ok");
            assert.equal(snapshot.prepare("SELECT status FROM tasks WHERE id='old-task'").get()?.status,"succeeded");
            assert.equal(snapshot.prepare("SELECT 1 FROM sqlite_master WHERE name='folder_execution_admissions'").get(),undefined);
        }finally{snapshot.close();}
        const scope="s",hash="h";
        current.reserveFolderAdmission("closed",scope,"a",hash);
        current.closeFolderAdmission("closed",scope,"a",hash);
        assert.throws(()=>current.createTask("closed","canvas-video",{},{}),/closed before admission/);
        current.reserveFolderCaptureIntent({taskId:"admitted",root:"/fixture",projectId:"project",episodeId:"ep",clipId:"clip",attemptId:"b",scope,inputHash:hash});
        current.reserveFolderAdmission("admitted",scope,"b",hash);
        current.createTask("admitted","canvas-video",{},{});
        assert.equal(current.folderAdmission("admitted")?.state,"admitted");
        current.createFolderProductionRun({planId:"fixture-run",root:"/fixture",scope,projectId:"project",plan:{fixture:true},targets:[{attemptId:"c",state:"pending"}]});
        assert.equal(current.folderProductionRun("fixture-run")?.targets.length,1);
        assert.throws(()=>current.closeFolderAdmission("admitted",scope,"b",hash),/cannot prove non-admission/);
    }finally{current.close();}
    const reopened=new BackendDatabase(file);
    try{
        assert.equal(reopened.folderAdmission("closed")?.state,"closed");
        assert.equal(reopened.folderAdmission("admitted")?.state,"admitted");
        assert.equal(reopened.folderCaptureIntent("admitted")?.state,"pending");
        assert.equal(reopened.folderProductionRun("fixture-run")?.targets[0].attemptId,"c");
        assert.equal(fs.readdirSync(dir).filter(n=>n.startsWith("runtime.sqlite.pre-folder-admission-")).length,1);
    }finally{reopened.close();}
});
