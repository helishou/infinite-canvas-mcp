import assert from "node:assert/strict";
import test from "node:test";
import type { CanvasNodeData } from "@/types/canvas";
import { copyCanvasSelection, pasteCanvasSelection } from "./canvas-clipboard-graph";

function node(id: string, x: number, groupId?: string): CanvasNodeData {
    return { id, title: id, type: "text", position: { x, y: 20 }, width: 120, height: 90, metadata: { content: id, groupId } };
}

test("paste places one bounding box, keeps internal edges and rebinds copied groups regardless of layer order", () => {
    const child = node("child", 90, "group");
    const group = { ...node("group", 20), type: "group" };
    const clipboard = copyCanvasSelection([child, group], [{ id: "in", fromNodeId: "group", toNodeId: "child" }], new Set(["group", "child"]), () => false);
    child.position.x = 100;
    child.metadata!.content = "changed";
    const pasted = pasteCanvasSelection(clipboard, [], () => false, size => {
        assert.deepEqual(size, { width: 190, height: 90 });
        return { x: 0, y: 45 };
    });
    const [nextChild, nextGroup] = pasted.nodes;
    assert.notEqual(nextGroup.id, group.id);
    assert.equal(nextChild.metadata?.groupId, nextGroup.id);
    assert.equal(nextChild.metadata?.content, "child");
    assert.deepEqual(nextChild.position, { x: 70, y: 45 });
    assert.deepEqual(nextGroup.position, { x: 0, y: 45 });
    assert.equal(pasted.connections[0].toNodeId, nextChild.id);
    assert.equal(pasted.connections[0].fromNodeId, nextGroup.id);
    assert.equal(clipboard.nodes[0].metadata?.groupId, group.id);
});

test("incoming references must still exist at paste time; stale groups and old outgoing edges stay detached", () => {
    const child = node("child Copy", 10, "old-group");
    const live = node("live", 50), missing = node("missing", 80), other = node("other", 110);
    const incoming = [live, missing, other].map(({ id }) => ({ id, fromNodeId: id, toNodeId: child.id }));
    const outgoing = { id: "out", fromNodeId: child.id, toNodeId: other.id };
    const clipboard = copyCanvasSelection([child, live, missing, other], [...incoming, outgoing], new Set([child.id]), n => n.id !== other.id);
    assert.deepEqual(clipboard.connections.map(c => c.id), [live.id, missing.id]);
    clipboard.connections.push(outgoing);
    const pasted = pasteCanvasSelection(clipboard, [live, other], () => true, () => ({ x: 10, y: 20 }));
    assert.equal(pasted.nodes[0].metadata?.groupId, undefined);
    assert.equal(pasted.nodes[0].title, child.title);
    assert.deepEqual(pasted.connections.map(c => c.fromNodeId), [live.id]);
});

test("property: ordered groups only refer to copied members and preserve surviving slot order", () => {
    let seed = 0x5e21ab1c;
    const next = (n: number) => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return seed % n;
    };
    for (let run = 0; run < 384; run++) {
        const count = 2 + next(19);
        const members = Array.from({ length: count }, (_, i) => node(`m${i}`, 100 * i, "group"));
        const slots = Array.from({ length: count * 3 }, () => members[next(count)].id);
        const group: CanvasNodeData = { ...node("group", -100), type: "group", metadata: { orderedGroup: true, groupSlots: ["outside", "group", ...slots] } };
        const chosen = new Set([group.id, ...members.filter(() => next(7) > 2).map(n => n.id)]);
        // Originals, including nonselected members, still exist on the destination canvas.
        const originals = [...members, group, node("outside", 3000)];
        const clipboard = copyCanvasSelection(originals, [], chosen, () => true);
        const pasted = pasteCanvasSelection(clipboard, originals, () => true, () => ({ x: 30, y: 40 }));
        const byOriginal = new Map(clipboard.nodes.map((n, i) => [n.id, pasted.nodes[i]]));
        const copy = byOriginal.get(group.id)!;
        assert.deepEqual(copy.metadata?.groupSlots, [...new Set(slots.filter(id => chosen.has(id)))].map(id => byOriginal.get(id)!.id), `fixture ${run}`);
        assert.equal(copy.metadata?.orderedGroup, true);
        for (const id of copy.metadata?.groupSlots || []) {
            assert.equal(originals.some(n => n.id === id), false, `fixture ${run}, retained original id`);
            assert.equal(pasted.nodes.find(n => n.id === id)?.metadata?.groupId, copy.id);
        }
        assert.deepEqual(group.metadata?.groupSlots, ["outside", "group", ...slots]);
    }
});

test("historical shared addresses are not copied or resurrected from an old clipboard",()=>{
    const history={...node("old",0),metadata:{sharedAssetHistoricalAlias:{sourceProjectId:"p",sourceNodeId:"source"}}};
    const ordinary=node("ordinary",150);
    const copied=copyCanvasSelection([history,ordinary],[],new Set(["old","ordinary"]),()=>false);
    assert.deepEqual(copied.nodes.map(n=>n.id),["ordinary"]);
    const oldPayload={nodes:[history,ordinary],connections:[]};
    const pasted=pasteCanvasSelection(oldPayload,[],()=>false,()=>({x:0,y:0}));
    assert.equal(pasted.nodes.length,1);
    assert.equal(pasted.nodes[0].title,"ordinary Copy");
});
