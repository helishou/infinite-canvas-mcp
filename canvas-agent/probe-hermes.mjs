import { HermesAgent } from "./dist/agent/hermes-agent.js";
const store = new Map();
// 复用真实 ai.config
const T = "082600abae3fc431431ef10609ac5771be9e";
const aiConfig = await fetch("http://127.0.0.1:17370/settings/ai-config?token=" + T).then(r => r.json()).then(j => j.config);
store.set("ai.config", aiConfig);
const settings = { get: (k) => store.get(k), set: (k, v) => store.set(k, v) };
const agent = new HermesAgent(settings, "http://127.0.0.1:17370", T);
const model = process.argv[2] || "hermes-local::opencode-go:deepseek-v4.1-flash";
const t0 = Date.now();
try {
  const out = await Promise.race([
    agent.structured({
      cwd: process.cwd(), prompt: "只回复两个字：好的", schema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      model, permissionMode: "full", allowRawText: true, onThread: () => undefined,
    }),
    new Promise((_, rej) => setTimeout(() => rej(new Error("TIMEOUT-45s")), 45000)),
  ]);
  console.log("OK", Date.now() - t0, "ms", JSON.stringify(out.output).slice(0, 100));
} catch (e) {
  console.log("FAIL", Date.now() - t0, "ms", e.message.slice(0, 200));
}
process.exit(0);
