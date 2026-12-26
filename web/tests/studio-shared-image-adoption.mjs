import assert from "node:assert/strict";

// Mounted Studio; exercise each real consumer of a committed-but-pending shared-image response.
export async function checkPendingAdoption(page) {
    const calls = []; let currentKey = "", revision = 1, dropNext = false;
    const asset = {
        id:"version-1",assetId:"role1",dramaId:"demo",sourceProjectId:"shared",sourceNodeId:"node1",
        sourceVersion:1,storageKey:"image:old",sha256:"a".repeat(64),snapshot:{title:"共用测试角色"},
        evidence:"integration",reviewStatus:"unreviewed",createdAt:"2026-01-01T00:00:00Z",
    };
    await page.route("**/production/shared-assets*", route=>route.fulfill({json:{ok:true,versions:[asset],assets:[]}}));
    await page.route("**/canvas/projects/shared*", route=>route.fulfill({json:{ok:true,project:{
        id:"shared",title:"共享",revision,connections:[],nodes:[{id:"node1",type:"character",title:"共用测试角色",
            metadata:{characterName:"共用测试角色",characterAssetId:"role1",characterImages:currentKey ? [{storageKey:currentKey}] : []}}]}}}));
    await page.route("**/media/upload-binary*",route=>route.fulfill({json:{ok:true,media:{
        url:"/media/image:actual",storageKey:"image:actual",bytes:70,mimeType:"image/png"}}}));
    await page.route("**/assets/adopt-shared-image*",route=>{
        calls.push(route.request().postDataJSON());
        currentKey=calls.at(-1).storageKey; revision++;
        assert.match(calls.at(-1).operationId,/^studio-adopt:/);
        const {projectId,nodeId,storageKey}=calls.at(-1);
        if (dropNext) { dropNext=false; return route.abort(); } // POST committed, HTTP receipt lost
        return route.fulfill({json:{ok:true,projectId,nodeId,storageKey,canvasRevision:revision,projectionPending:true}});
    });
    const notice=page.getByText("已采用，共享引用正在同步", {exact:true});
    await page.getByRole("button",{name:"版本记录与对比",exact:true}).click();
    await page.getByLabel("选择对比的集").selectOption("ep1");
    await page.getByRole("button",{name:"采纳此版本",exact:true}).click();
    await notice.waitFor();
    assert.deepEqual(calls.map(c=>[c.projectId,c.nodeId,c.storageKey]),[["shared","node1","image:old"]]);
    assert.equal(await page.getByRole("button",{name:"当前采用",exact:true}).isDisabled(),true);
    await page.reload();
    await page.getByRole("button",{name:"项目资产",exact:true}).click();
    await page.getByRole("button",{name:"版本记录与对比",exact:true}).click();
    await page.getByLabel("选择对比的集").selectOption("ep1");
    assert.equal(await page.getByRole("button",{name:"当前采用",exact:true}).isDisabled(),true);
    assert.equal(calls.length,1);
    await page.getByRole("button",{name:"资产库",exact:true}).click();
    await page.locator("[data-studio-cast-card]").filter({hasText:"共用测试角色"}).first().click();
    await notice.waitFor({state:"hidden"});
    const input=page.locator("[data-studio-cast-image-upload]");
    await input.setInputFiles({name:"test.png",mimeType:"image/png",
        buffer:Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9WlkwQAAAABJRU5ErkJggg==","base64")});
    await notice.waitFor();
    assert.deepEqual(calls.map(c=>[c.projectId,c.nodeId,c.storageKey]),[["shared","node1","image:old"],["shared","node1","image:actual"]]);
    assert.equal(await page.getByRole("button",{name:"上传形象图",exact:true}).isEnabled(),true);
    // Restore the older A after B. This is a new intent; lose its POST reply after commit.
    await page.getByRole("button",{name:"版本记录与对比",exact:true}).click();
    await page.getByLabel("选择对比的集").selectOption("ep1");
    dropNext=true;
    await page.getByRole("button",{name:"采纳此版本",exact:true}).click();
    await page.getByText("已核实，共享画布正在使用这张图",{exact:true}).waitFor();
    assert.deepEqual(calls.map(c=>c.storageKey),["image:old","image:actual","image:old"]);
    assert.equal(new Set(calls.map(c=>c.operationId)).size,3);
    assert.equal(await page.getByRole("button",{name:"当前采用",exact:true}).isDisabled(),true);
    console.log("PASS real Studio: version and character pending adoption, durable selection after reload; A→B→A with three fresh intents and a dropped POST recovered by reading the canvas");

}
