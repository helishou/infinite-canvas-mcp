"""Optional offline interop check. Run in a Python environment that can import the pinned
official NousResearch/hermes-agent checkout (via PYTHONPATH), plus aiohttp. No Hermes account,
model credentials, subscriptions, or deliveries to a real chat. Node test dependencies required."""
import asyncio
import json
import os
from pathlib import Path
import secrets
import tempfile
from unittest.mock import patch

async def main():
    with tempfile.TemporaryDirectory() as home:
        os.environ["HERMES_HOME"] = home
        from aiohttp import web
        from gateway.config import PlatformConfig
        from gateway.platforms.webhook import WebhookAdapter
        from gateway.platforms import webhook_ingress

        key = secrets.token_hex(32)
        adapter = WebhookAdapter(PlatformConfig(extra={
            "host": "127.0.0.1", "routes": {"canvas": {"signature": "generic", "secret": key,
                "events": ["canvas.hosted.blocked", "canvas.hosted.completed"], "prompt": "Review {event_type}"}}}))
        seen = set()
        async def receipt_only(_adapter, event):
            # Stop at the actual producer-admission boundary; no model, plugin or external session runs.
            if event.message_id in seen:
                event._webhook_duplicate = True
            seen.add(event.message_id)
            return None
        app = web.Application()
        app.router.add_post("/webhooks/{route_name}", adapter._handle_webhook)
        runner = web.AppRunner(app)
        await runner.setup()
        site = web.TCPSite(runner, "127.0.0.1", 0)
        await site.start()
        try:
            port = runner.addresses[0][1]
            with patch.object(webhook_ingress, "admit_producer", receipt_only):
                js = '''
                    import {readHermesRoute,sendHermesNotice} from "./src/drama/hosted-hermes-transport.ts";
                    const route=readHermesRoute(process.env), send=(id,phase)=>sendHermesNotice(route,id,Buffer.from(JSON.stringify({event_type:"canvas.hosted."+phase})),new AbortController().signal);
                    const responses=[];
                    for(const [id,phase] of [["stable-block","blocked"],["stable-block","blocked"],["stable-complete","completed"],["ordinary","running"]]) responses.push(await send(id,phase));
                    console.log(JSON.stringify(responses));
                '''
                p=await asyncio.create_subprocess_exec("node","--import","tsx","--input-type=module","-e",js,
                    cwd=Path(__file__).resolve().parents[1],
                    env={"PATH":os.environ["PATH"],"HOME":home,"CANVAS_HERMES_WEBHOOK_ENABLED":"true",
                        "CANVAS_HERMES_WEBHOOK_URL":f"http://127.0.0.1:{port}/webhooks/canvas","CANVAS_HERMES_WEBHOOK_SECRET":key},
                    stdout=asyncio.subprocess.PIPE)
                stdout,_=await asyncio.wait_for(p.communicate(),30)
                assert p.returncode==0
                responses=json.loads(stdout)
                assert [(r["ack"],r["code"]) for r in responses]==[("accepted",202),("duplicate",200),("accepted",202),("ignored",200)],responses
                assert seen=={"stable-block","stable-complete"},seen
                print("Official Hermes webhook route: 202 accepted, 200 duplicate, 202 accepted, 200 ignored; model calls: 0")
        finally:
            await runner.cleanup()
if __name__=="__main__":
    asyncio.run(main())
