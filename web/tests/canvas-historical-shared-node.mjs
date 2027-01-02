import assert from "node:assert/strict";
import { checkCanvasSurface } from "./mocked-canvas-surface.mjs";
const project={
    id:"overlay-test-main",title:"Historical identity",revision:1,createdAt:"2026-01-01T00:00:00Z",updatedAt:"2026-01-01T00:00:00Z",
    viewport:{x:0,y:0,k:1},connections:[],chatSessions:[],activeChatId:null,backgroundMode:"lines",showImageInfo:false,
    nodes:[
        {id:"old",type:"character",title:"历史角色",position:{x:120,y:240},width:260,height:230,metadata:{
            characterName:"历史角色",characterDescription:"历史设定",sharedAssetHistoricalAlias:{sourceProjectId:"overlay-test-main",sourceNodeId:"canonical"}}},
        {id:"canonical",type:"character",title:"权威角色",position:{x:470,y:240},width:260,height:230,metadata:{characterName:"权威角色"}}
    ]
};
await checkCanvasSurface(project,async({page,theme,writes})=>{
    const old=page.locator('[data-node-id="old"]'),canonical=page.locator('[data-node-id="canonical"]');
    const link=old.getByRole("button",{name:/历史共享节点（只读）.*查看源资产/});
    await link.waitFor();
    await old.dblclick({position:{x:110,y:110}});
    assert.equal(await page.locator(".ant-modal:visible").count(),0);
    await old.click({position:{x:110,y:110}});
    await page.keyboard.press("Delete");
    await old.waitFor();
    await link.click();
    await page.waitForURL(/nodeId=canonical/);
    await canonical.waitFor();
    await canonical.dblclick({position:{x:110,y:110}});
    await page.locator(".ant-modal:visible").waitFor();
    await page.locator(".ant-modal:visible .ant-modal-close").click();
    assert.deepEqual(writes.filter(p=>/\/(generation|tasks|ops)(?:\/|$)/.test(p)),[]);
    console.log("passed",theme,"historical source link, protected delete, normal edit");
},{standalone:true});
