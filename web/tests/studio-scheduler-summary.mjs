import assert from "node:assert/strict";

// node tests/studio-refresh.mjs --scheduler-summary [--dark]
// Exercise the actual Studio rail, queue, and explicit authorization against synthetic HTTP only.
export async function checkSchedulerSummary(page, origin, theme) {
    const episodes = Array.from({ length:4 }, (_, i) => ({
        id:"ep"+i, canvasId:"canvas"+i, episodeNumber:i+1, title:"第"+(i+1)+"集", fullPlot:"试验剧本",
        ...(i===0 ? {finalResource:"video:final"} : {}),
    }));
    const base = { executing:0, dispatchable:0, waitingResource:0, waitingUpstream:0, waitingInput:0, needsVerification:0, outsideScope:0, waitingRetry:0, paused:0, restoring:0, failed:0, awaitingReview:0 };
    const states = [base,{...base,needsVerification:40},{...base,outsideScope:25},{...base,outsideScope:1}];
    let refreshed=0;
    let paused=false;
    const writes=[];
    const verification = { id:"old-workflow", jobId:"old-workflow", stage:"segment_video", kind:"segment_video", episodeId:"ep1", segmentId:"S1",
        status:"failed", waitKind:"verification", waitReason:"旧成片工作流待核验；保留原片并自动对账" };
    const assets = { id:"pending-assets", stage:"assets", kind:"assets", episodeId:"ep3", status:"queued", waitKind:"scope", waitReason:"不在本轮授权范围" };
    const count=[60,62,64,49];
    await page.route("**/drama/**", route => {
        const req=route.request(), path = new URL(req.url()).pathname;
        if (path.endsWith("/pipeline/resume")) {
            writes.push(req.postDataJSON());
            paused=false;
            return route.fulfill({json:{ok:true}});
        }
        if (path.endsWith("/pipeline/pause")) {
            writes.push("pause");
            paused=true;
            return route.fulfill({json:{ok:true}});
        }
        if (req.method()==="POST" && path.endsWith("/pipeline/start")) {
            writes.push("unexpected-start");
            return route.fulfill({json:{ok:true}});
        }
        if (path.endsWith("/pipeline/status")) {
            refreshed++;
            return route.fulfill({json:{ok:true,pipelineState:paused?"paused":"running",pause:{paused},pipeline:{drama_id:"demo",status:paused?"paused":"running",review_mode:"auto",media_mode:"auto",revision:1},
                activeScope:{kind:"episode",episodeIds:["ep1"],operationIds:[]}, episodeExecution:Object.fromEntries(episodes.map((ep,i)=>[ep.id,states[i]])),
                jobs:[assets],segmentJobs:[verification],jobCounts:{failed:1,historicalVerificationFailures:1,queued:1,running:0,succeeded:0}}});
        }
        if (path.endsWith("/projects/demo/episodes")) return route.fulfill({json:{ok:true,episodes}});
        const match=/\/drama\/episodes\/ep(\d+)(\/production(?:\/clip-videos\/current)?)?$/.exec(path);
        if (match) {
            const i=Number(match[1]), total=count[i], segments=Array.from({length:total},(_,n)=>({id:"S"+(n+1),shot_ids:["Q"+(n+1)]}));
            if (path.endsWith("/clip-videos/current")) return route.fulfill({json:{ok:true,promptReady:[60,62,39,0][i],
                clipVideos:segments.slice(0,i<2?total:0).map((seg,n)=>({clipId:seg.id,storageKey:"video:"+seg.id,outputState:i===0&&n===0?"outdated":i===0||n<22?"current":"unverified",inputOutdated:i===0&&n===0,durationMs:1000}))}});
            if (path.endsWith("/production")) return route.fulfill({json:{ok:true,production:{episodeId:"ep"+i,revision:1,draft:{director:{source:{fps_num:24,fps_den:1,
                segments,shots:segments.map((seg,n)=>({id:seg.shot_ids[0],duration_frames:24,action:"试验镜头"+n}))},
                workflow:i===0?{finalResource:{storageKey:"video:final"}}:{}}}}}});
            return route.fulfill({json:{ok:true,canvas:{id:"canvas"+i,revision:1,nodes:i===0?[{ id:"h3", type:"minimax-h3:video",metadata:{productionOwner:{kind:"episode",id:"ep0"},segments:segments.map((seg,n)=>({id:"P"+n,productionClipProjection:{targetId:seg.id},prompt:"试验",duration:1,resultStorageKey:"video:"+seg.id,inputOutdated:n===0}))}}]:[]}}});
        }
        return route.fallback();
    });
    await page.setViewportSize({width:1366,height:840});
    // Select an unfinished third episode so first two rows use their authoritative clip summary.
    await page.goto(origin+"/tests/studio-refresh.html?dramaId=demo&episodeId=ep2&theme="+theme);
    const rail=page.locator("#studio-episodes"), blocker=page.locator("[data-studio-current-blocker]"), status=page.locator("[data-studio-capsule]");
    await rail.getByText("成片已生成",{exact:true}).waitFor();
    await rail.getByText(/工作流待核验.*62\/62/).first().waitFor();
    await rail.getByText(/等待继续制作.*39\/64/).first().waitFor();
    await rail.getByText(/等待准备素材/).first().waitFor();
    await status.locator("[data-studio-blocker-count]").waitFor();
    assert.equal(await rail.locator("[data-studio-current-blocker]").count(),0,"blocking details do not take any space in the episode rail");
    assert.equal(await blocker.isVisible(),false,"details require a click");
    const list = rail.locator("[data-studio-status-grid]");
    const beforeHeight = await list.evaluate(el => el.clientHeight);
    await status.click();
    await blocker.getByText(/第 2 集/).waitFor();
    assert.equal(await list.evaluate(el => el.clientHeight),beforeHeight,"opening details must not shrink or move the episode list");
    const before = refreshed;
    const read = page.waitForResponse(res=>res.request().method()==="GET"&&new URL(res.url()).pathname.endsWith("/pipeline/status"));
    await blocker.getByRole("button",{name:"刷新核验状态"}).click();
    await read;
    assert.ok(refreshed>before);
    await blocker.getByRole("button",{name:"查看详情"}).click();
    await page.locator("[data-studio-queue-panel]").waitFor();
    assert.deepEqual(writes,[],"read-only status and detail actions never submit generation");
    await page.locator("[data-studio-queue-toggle]").click();
    await blocker.waitFor({state:"hidden"});
    await status.click();
    await blocker.getByRole("button",{name:"继续整剧"}).click();
    const modal=page.getByRole("dialog");
    await modal.getByText(/可能派发尚未完成/).waitFor();
    assert.deepEqual(writes,[]);
    const resumed=page.waitForRequest(req=>req.method()==="POST"&&new URL(req.url()).pathname.endsWith("/pipeline/resume"));
    await modal.getByRole("button",{name:"继续整剧"}).click();
    await resumed;
    assert.deepEqual(writes,[{scope:"drama"}]);
    // Menu entry must use the current authorization scope, not silently restart the whole pipeline.
    await page.getByRole("button",{name:"暂停",exact:true}).click();
    await page.getByRole("button",{name:"继续制作",exact:true}).waitFor();
    const more=page.locator("[data-studio-more-actions]");
    await more.click();
    await page.getByRole("menuitem",{name:"继续制作（当前授权 1 集）"}).click();
    await page.getByRole("button",{name:"暂停",exact:true}).waitFor();
    assert.deepEqual(writes,[{scope:"drama"},"pause",{scope:"current"}]);
    // The rail announces input changes independently from existing final. The header jumps to the changed-only board.
    await rail.getByText("1 段输入变化",{exact:true}).waitFor();
    await rail.getByText("成片已生成",{exact:true}).click();
    await page.waitForURL(url=>url.searchParams.get("episodeId")==="ep0");
    // The only changed-input filter on the storyboard is its own list toolbar.
    // Other workspaces keep the shortcut so users can jump directly to that list.
    await page.locator('[data-studio-workspace="story"]').click();
    try{
        await page.waitForURL(url=>url.searchParams.get("episodeId")==="ep0"&&url.searchParams.get("workspace")==="story");
    }catch(error){throw new Error("Workspace command lost: "+JSON.stringify({url:page.url(),header:await page.locator("[data-studio-episode-header]").innerText().catch(()=>null)}),{cause:error});}
    await page.locator('[data-studio-workspace="story"][aria-pressed="true"]').waitFor();
    const changed=page.locator("[data-studio-episode-header]").getByRole("button",{name:"查看 1 段输入变化"});
    await page.locator('[data-studio-episode-header] h2').getByText("第1集",{exact:true}).waitFor();
    await changed.waitFor();
    await changed.click();
    await page.waitForURL(/episodeId=ep0.*workspace=shots.*studioFilter=outdated/);
    await page.locator("[data-studio-segment-filter]").waitFor();
    assert.equal(await page.locator("[data-studio-episode-header]").getByRole("button",{name:/查看 .*段输入变化/}).count(),0);
    assert.equal(await page.locator("[data-studio-segment-filter]").getByRole("button",{name:/输入有变化/}).count(),1);
    assert.equal(await page.locator("[data-segment]").count(),1);
    assert.equal(await page.locator("[data-segment]").first().getAttribute("data-segment"),"S1");
    await page.locator('[data-studio-workspace="story"]').click();
    assert.equal(new URL(page.url()).searchParams.has("studioFilter"),false);
    assert.deepEqual(writes,[{scope:"drama"},"pause",{scope:"current"}],"viewing and filtering are read-only");
    console.log(theme, "four-episode scheduler summary, independent input changes, safe scope resume and read-only navigation");
}
