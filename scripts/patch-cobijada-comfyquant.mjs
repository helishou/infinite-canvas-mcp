#!/usr/bin/env node
// Repair a pruned H3 int8_convrot checkpoint that lacks .comfy_quant descriptors.
// Copies the original weight payload verbatim and appends the 72-byte U8 descriptors
// declared by the checkpoint's own __metadata__._quantization_metadata (falling back
// to a structurally identical reference checkpoint when that metadata is absent).
import fs from "node:fs";
import path from "node:path";

const MODELS = "D:/ComfyUIV16/ComfyUI/models/diffusion_models";
const BAD = path.join(MODELS, "Cobijada_H3_Hybrid_Uncensored_pruned_hybrid_int8_convrot_pruned.safetensors");
const REF = path.join(MODELS, "minimax_h3_ref2va_pruned_int8_convrot.safetensors");
const OUT = path.join(MODELS, "Cobijada_H3_Hybrid_Uncensored_pruned_hybrid_int8_convrot_pruned.comfyquant.safetensors");
const PREFIX = "model.diffusion_model.";

function readHeader(file) {
    const fd = fs.openSync(file, "r");
    try {
        const len = Buffer.alloc(8);
        if (fs.readSync(fd, len, 0, 8, 0) !== 8) throw new Error("cannot read header length: " + file);
        const size = Number(len.readBigUInt64LE(0));
        const buf = Buffer.alloc(size);
        if (fs.readSync(fd, buf, 0, size, 8) !== size) throw new Error("cannot read header: " + file);
        return { header: JSON.parse(buf.toString("utf8")), headerBytes: size, dataStart: 8 + size };
    } finally { fs.closeSync(fd); }
}

function payload(file, entry, dataStart) {
    const [start, end] = entry.data_offsets;
    const buf = Buffer.alloc(end - start);
    const fd = fs.openSync(file, "r");
    try { fs.readSync(fd, buf, 0, buf.length, (dataStart ?? 8) + start); } finally { fs.closeSync(fd); }
    return buf;
}

const bad = readHeader(BAD);
const ref = readHeader(REF);
const strip = (k) => k.startsWith(PREFIX) ? k.slice(PREFIX.length) : k;
const refQuant = new Map(
    Object.entries(ref.header).filter(([k]) => k.endsWith(".comfy_quant")).map(([k, v]) => [k.slice(0, -".comfy_quant".length), v])
);
const badI8 = Object.entries(bad.header)
    .filter(([, v]) => v && v.dtype === "I8")
    .map(([k]) => strip(k).slice(0, -".weight".length));
const metaLayers = bad.header.__metadata__?._quantization_metadata
    ? JSON.parse(bad.header.__metadata__._quantization_metadata).layers || {}
    : null;
const dataEnd = Math.max(...Object.values(bad.header).filter((v) => v && v.data_offsets).map((v) => v.data_offsets[1]));
const out = { ...bad.header };
const quant = [];
const expected = new Map();
for (let i = 0; i < badI8.length; i++) {
    const stem = badI8[i];
    const conf = metaLayers ? (metaLayers[stem] ?? metaLayers[PREFIX + stem]) : null;
    if (metaLayers && !conf) throw new Error("checkpoint metadata lacks descriptor for: " + stem);
    let bytes = conf ? Buffer.from(JSON.stringify(conf), "utf8") : null;
    if (refQuant.has(stem)) {
        const refBytes = payload(REF, refQuant.get(stem), ref.dataStart);
        if (!bytes || JSON.stringify(JSON.parse(refBytes.toString("utf8"))) === JSON.stringify(conf)) bytes = refBytes;
    }
    if (!bytes) throw new Error("no descriptor source for: " + stem);
    const key = PREFIX + stem + ".comfy_quant";
    const off = dataEnd + i * 72;
    if (bytes.length !== 72) throw new Error("unexpected descriptor length for " + stem + ": " + bytes.length);
    out[key] = { dtype: "U8", shape: [72], data_offsets: [off, off + 72] };
    quant.push(bytes);
    expected.set(key, bytes);
}
const headerBuf = Buffer.from(JSON.stringify(out), "utf8");
const newDataStart = 8 + headerBuf.length;
if (fs.existsSync(OUT)) fs.unlinkSync(OUT);
const outFd = fs.openSync(OUT, "wx");
try {
    const srcFd = fs.openSync(BAD, "r");
    const chunk = Buffer.alloc(32 * 1024 * 1024);
    try {
        let pos = bad.dataStart, written = 0;
        while (pos < dataEnd) {
            const want = Math.min(chunk.length, dataEnd - pos);
            const got = fs.readSync(srcFd, chunk, 0, want, pos);
            if (got !== want) throw new Error("short read at " + pos);
            let off = 0;
            while (off < got) off += fs.writeSync(outFd, chunk, off, got - off, newDataStart + written + off);
            written += got; pos += got;
        }
    } finally { fs.closeSync(srcFd); }
    for (let i = 0; i < quant.length; i++) fs.writeSync(outFd, quant[i], 0, quant[i].length, newDataStart + dataEnd + i * 72);
    const len = Buffer.alloc(8); len.writeBigUInt64LE(BigInt(headerBuf.length));
    fs.writeSync(outFd, len, 0, 8, 0);
    fs.writeSync(outFd, headerBuf, 0, headerBuf.length, 8);
} finally { fs.closeSync(outFd); }
const verify = readHeader(OUT);
const expectedSize = newDataStart + dataEnd + quant.length * 72;
if (fs.statSync(OUT).size !== expectedSize) throw new Error("size mismatch");
const head = payload(BAD, { data_offsets: [0, 4096] }, bad.dataStart);
const outHead = payload(OUT, { data_offsets: [0, 4096] }, verify.dataStart);
if (!head.equals(outHead)) throw new Error("weight payload mismatch");
for (const [key, bytes] of expected) {
    if (!payload(OUT, verify.header[key], verify.dataStart).equals(bytes)) throw new Error("quant payload mismatch: " + key);
}
if (Object.keys(verify.header).filter((k) => k.endsWith(".comfy_quant")).length !== badI8.length) throw new Error("quant key count mismatch");
console.log(`OK ${OUT} keys=${Object.keys(verify.header).length} quant=${badI8.length} bytes=${fs.statSync(OUT).size}`);
