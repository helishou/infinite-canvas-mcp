import assert from "node:assert/strict";
import fs from "node:fs";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import test from "node:test";

import { BackendDatabase } from "../db.js";
import { startServer } from "../server.js";
import { createStores } from "../stores/index.js";

test("媒体 GET/HEAD 免 token，但上传和删除仍要求 token", async (t) => {
  const db = new BackendDatabase(":memory:");
  const app = startServer(db, { url: "http://127.0.0.1", token: "test-secret", port: 0, origins: [] }).app;
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const created = await fetch(`${url}/media/upload`, {
      method: "POST",
      headers: { authorization: "Bearer test-secret", "content-type": "application/json" },
      body: JSON.stringify({ dataUrl: "data:text/plain;base64,aGVsbG8=", name: "x.txt" }),
    });
    const createdBody = await created.json() as { media: { url: string }; error?: string };
    assert.equal(created.status, 201, createdBody.error);
    const { media } = createdBody;
    const readMedia = await fetch(`${url}${media.url}`);
    assert.equal(readMedia.status, 200);
    // 跨域下载方（FileSaver）先用 HEAD 探测媒体可用性，401 会让下载退化成新标签页打开。
    const headMedia = await fetch(`${url}${media.url}`, { method: "HEAD" });
    assert.equal(headMedia.status, 200);
    assert.equal(headMedia.headers.get("accept-ranges"), "bytes");
    assert.equal(await headMedia.text(), "");
    assert.equal((await fetch(`${url}/media/missing-key`, { method: "HEAD" })).status, 404);
    const svg = await fetch(`${url}/media/upload`, {
      method: "POST",
      headers: { authorization: "Bearer test-secret", "content-type": "application/json" },
      body: JSON.stringify({ dataUrl: `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"/>').toString("base64")}`, name: "diagram.svg" }),
    });
    assert.equal(svg.status, 201);
    const svgMedia = await svg.json() as { media: { url: string } };
    const readSvg = await fetch(`${url}${svgMedia.media.url}`);
    assert.equal(readSvg.status, 200);
    assert.equal(readSvg.headers.get("content-type"), "image/svg+xml");
    assert.match(readSvg.headers.get("content-security-policy") || "", /sandbox; default-src 'none'/);
    const upload = await fetch(`${url}/media/upload`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ dataUrl: "data:text/plain;base64,aGVsbG8=", name: "y.txt" }),
    });
    assert.equal(upload.status, 401);
    const archivePreflight = await fetch(`${url}/media/archive/preflight`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ files: [] }),
    });
    assert.equal(archivePreflight.status, 401);
    const del = await fetch(`${url}/media/missing`, { method: "DELETE" });
    assert.equal(del.status, 401);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  }
});

test("review playback and range reads bind to the displayed archived video digest", async () => {
  const db = new BackendDatabase(":memory:");
  const { media } = createStores(db);
  const key = "video:review";
  const save = (bytes: string) => media.store(Buffer.from(bytes), { storageKey: key, name: "review.mp4", mimeType: "video/mp4", category: "output" });
  const a = save("old video");
  const app = startServer(db, { url: "http://127.0.0.1", token: "test-secret", port: 0, origins: [] }).app;
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/media/${encodeURIComponent(key)}`;
  try {
    const reviewed = base + "?reviewSha256=" + a.sha256;
    const first = await fetch(reviewed, { headers: { range: "bytes=0-2" } });
    assert.equal(first.status, 206);
    assert.equal(first.headers.get("cache-control"), "no-store");
    assert.equal(await first.text(), "old");
    // Tamper the archived bytes without changing the catalog or byte length.
    // A previously displayed review URL must not serve these different bytes.
    const file=media.meta(key)!.filePath;
    assert.equal(Buffer.byteLength("badvideo!"),Buffer.byteLength("old video"));
    fs.writeFileSync(file,"badvideo!");
    const replaced=await fetch(reviewed,{headers:{range:"bytes=0-2"}});
    assert.equal(replaced.status,409);assert.equal(await replaced.text(),"");

    const b = save("new video");
    const stale = await fetch(reviewed, { headers: { range: "bytes=0-2" } });
    assert.equal(stale.status, 409);
    assert.equal(await stale.text(), "");
    const updated = await fetch(base + "?reviewSha256=" + b.sha256);
    assert.equal(updated.status, 200);
    assert.equal(await updated.text(), "new video");
    assert.equal(await (await fetch(base)).text(), "new video");
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close();
  }
});

test("installed workspace media CLI retrieves exact archived bytes from the real Backend and rejects stale input",async t=>{
    const db=new BackendDatabase(":memory:"),{media}=createStores(db);
    const data=Buffer.from("fixed reference version");
    const stored=media.store(data,{name:"portrait.png",mimeType:"image/png",category:"input"});
    const app=startServer(db,{url:"http://127.0.0.1",token:"test-secret",port:0,origins:[]}).app;
    const server=app.listen(0,"127.0.0.1");await once(server,"listening");
    const {execFile}=await import("node:child_process");const {promisify}=await import("node:util");
    const {fileURLToPath}=await import("node:url");const path=await import("node:path");const os=await import("node:os");
    const dir=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"canvas-media-http-")));
    t.after(async()=>{server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));db.close();fs.rmSync(dir,{recursive:true,force:true});});
    const cli=fileURLToPath(new URL("../../../canvas-agent/dist/canvas-cli.js",import.meta.url));
    const output=path.join(dir,"portrait.png");
    const invoke=(file:string)=>promisify(execFile)(process.execPath,[cli,"media","fetch","--storage-key",stored.storageKey,"--sha256",stored.sha256!,"--out",file],{env:{...process.env,INFINITE_CANVAS_BACKEND_URL:"http://127.0.0.1:"+(server.address() as AddressInfo).port,INFINITE_CANVAS_BACKEND_TOKEN:"test-secret"}});
    const result=JSON.parse((await invoke(output)).stdout);assert.equal(result.sha256,stored.sha256);
    assert.deepEqual(fs.readFileSync(output),data);
    fs.writeFileSync(stored.filePath,"tampered reference file");
    const stale=path.join(dir,"stale.png");
    await assert.rejects(()=>invoke(stale),/HTTP 409/);assert.equal(fs.existsSync(stale),false);
});
