// The limit applies to the diagnostic we persist, never to the JSON before parsing.
const LIMIT = 4000;
const HEADER = "Prompt outputs failed validation";
const hidden = "[redacted]";
const record = (v: unknown): Record<string, unknown> =>
    v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : {};
const clip = (s: string, limit: number) => s.length <= limit ? s : s.slice(0, limit - 1) + "…";
const secretName = /(?:api[_ -]?key|auth(?:orization)?|cookie|credential|pass(?:word|wd)|secret|(?:access|refresh|auth|bearer)[_ -]?token|token$|密钥|密码|令牌)/i;
const sensitiveText = /(?:\b(?:basic|bearer)\s+\S|(?:api[_ -]?key|authorization|cookie|pass(?:word|wd)|secret|token|密钥|密码|令牌)["']?\s*[:=]|:\/\/[^\s/]+@|:\/\/[^\s]*[?#]|data:[\w./+-]+[;,]|-----BEGIN .*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|hf_)[A-Za-z0-9_-]{8,})/i;

function text(v: unknown, limit = 220): string {
    if (typeof v !== "string" && typeof v !== "number" && typeof v !== "boolean") return "";
    const s = String(v);
    // Omit the whole field instead of leaving part of a quoted or multiline secret visible.
    return sensitiveText.test(s) ? hidden : clip(s.replace(/\s+/g, " ").trim(), limit);
}

function describe(entry: unknown): string {
    if (typeof entry === "string") return text(entry);
    const e = record(entry), info = record(e.extra_info);
    const input = text(info.input_name, 100);
    const parts = [text(e.type), input && `input=${input}`];
    if (info.node_id != null) parts.push(`node=${text(info.node_id, 80)}`);
    if (info.class_type) parts.push(text(info.class_type));
    if (input && secretName.test(input)) {
        parts.push(hidden);
    } else {
        parts.push(text(e.message), text(e.details, 420));
        if (e.type === "value_not_in_list") {
            const received = text(info.received_value, 120);
            if (received) parts.push(`value=${received}`);
            const config = info.input_config;
            // ComfyUI schemas represent a combo as [[...]] or ["COMBO", { options: [...] }].
            const choices = Array.isArray(config)
                ? (Array.isArray(config[0]) ? config[0] : record(config[1]).options) : undefined;
            if (Array.isArray(choices) && choices.length) {
                const preview = choices.slice(0, 5).map(v => text(v, 100)).filter(Boolean);
                if (preview.length) parts.push(`options=[${preview.join(", ")}${choices.length > 5 ? ", …" : ""}]`);
            }
        }
    }
    return [...new Set(parts.filter(Boolean))].join(" · ");
}

function formatBody(body: Record<string, unknown>): string {
    const top = describe(body.error) || text(body.message);
    let output = top;
    for (const [id, raw] of Object.entries(record(body.node_errors))) {
        const node = record(raw);
        if (!Array.isArray(node.errors)) continue;
        for (const issue of node.errors) {
            const detail = describe(issue);
            if (!detail) continue;
            if (output === top && !output.includes(HEADER)) output = top ? `${HEADER}\n${top}` : HEADER;
            output += `\n${text(id, 80)}(${text(node.class_type, 100) || "?"}): ${detail}`;
            if (output.length >= LIMIT) return clip(output, LIMIT);
        }
    }
    return clip(output, LIMIT);
}

// Keep the public bridge helpers while both actual submitters consume readComfyPromptResponse.
export const formatComfyNodeErrors = (nodeErrors: unknown) => formatBody({ node_errors: nodeErrors }) || HEADER;
export function formatComfyPromptErrorDetails(raw: string): string {
    try { return formatBody(record(JSON.parse(raw))); }
    catch {
        // Proxy/HTML/truncated responses may contain an echoed request or credentials.
        // Preserve familiar status text, but do not copy arbitrary unstructured bodies into task history.
        const status = raw.trim();
        return /^(?:bad gateway|gateway time-?out|service unavailable|unauthorized|forbidden|bad request|internal server error|not found|too many requests)\.?$/i.test(status) ? status : "";
    }
}

export type ComfyPromptSubmission = { prompt_id: string; node_errors?: unknown };

export class ComfyPromptResponseError extends Error {
    constructor(readonly status: number, message: string) { super(message); }
}

export async function readComfyPromptResponse(response: Response): Promise<ComfyPromptSubmission> {
    if (!response.ok) {
        const details = formatComfyPromptErrorDetails(await response.text());
        throw new ComfyPromptResponseError(response.status, `ComfyUI /prompt failed: HTTP ${response.status}${details ? ": " + details : ""}`);
    }
    // A malformed success receipt doesn't prove rejection; don't expose SyntaxError's raw JSON snippet.
    const raw = await response.text();
    let body: Record<string, unknown>;
    try { body = record(JSON.parse(raw)); }
    catch { throw new ComfyPromptResponseError(response.status, "ComfyUI did not return a valid JSON receipt"); }
    if (typeof body.prompt_id !== "string" || !body.prompt_id) {
        throw new ComfyPromptResponseError(response.status, formatBody(body) || "ComfyUI did not return prompt_id");
    }
    return { prompt_id: body.prompt_id, ...(body.node_errors === undefined ? {} : { node_errors: body.node_errors }) };
}
