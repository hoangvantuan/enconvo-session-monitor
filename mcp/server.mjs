#!/usr/bin/env node
// Session Monitor: a Space that shows, read-only and live, the requests and responses of every agent
// session on this computer: Claude Code, Enconvo's own agents, opencode and Antigravity.
// Enconvo starts this MCP server and talks JSON-RPC over stdin/stdout (one message per line); logs go to stderr.
// It keeps no copy of the data: every tool reads the agents' own files when it is called, so each computer
// shows its own sessions. No dependencies (node:sqlite is built into Node 22.5+).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE_VERSION = (() => {
    try { return JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version || "0.1.0"; } catch { return "0.1.0"; }
})();
const SERVER = { name: "session_monitor", title: "Session Monitor", version: PACKAGE_VERSION };
const PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const VIEW_URI = "ui://" + SERVER.name + "/view.html";
const VIEW_MIME = "text/html;profile=mcp-app";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOME = os.homedir();
/** Longest text one message block carries, in characters */
const MAX_TEXT = 30_000;
/** How much text one answer to the agent carries, in characters */
const AGENT_TEXT = 60_000;

let DatabaseSync = null;
let sqliteError = null;
try {
    ({ DatabaseSync } = await import("node:sqlite"));
} catch (error) {
    sqliteError = error;
}

function iconUrl() {
    for (const [file, type] of [["icon.svg", "image/svg+xml"], ["icon.png", "image/png"]]) {
        try { return "data:" + type + ";base64," + fs.readFileSync(path.join(HERE, "..", "assets", file)).toString("base64"); } catch { /* next */ }
    }
    return undefined;
}

// ───────────────────────────── helpers

const cut = (value) => {
    if (value === null || value === undefined) return "";
    const s = typeof value === "string" ? value : JSON.stringify(value, null, 1);
    return s.length > MAX_TEXT ? s.slice(0, MAX_TEXT) + "\n… [cắt bớt " + (s.length - MAX_TEXT) + " ký tự]" : s;
};
const isoMs = (s) => { const t = Date.parse(s ?? ""); return Number.isNaN(t) ? null : t; };
/** SQLite's CURRENT_TIMESTAMP text is UTC without a zone */
const sqlUtcMs = (s) => {
    if (s === null || s === undefined) return null;
    if (typeof s === "number") return s < 1e12 ? Math.round(s * 1000) : s;
    const t = Date.parse(String(s).replace(" ", "T") + "Z");
    return Number.isNaN(t) ? null : t;
};
const msg = (uid, ts, role, kind, text, extra = {}) => ({ uid: String(uid), ts, role, kind, text: cut(text), ...extra });
const parseJson = (s, fallback = null) => { try { return JSON.parse(s); } catch { return fallback; } };

function openDb(file) {
    if (!DatabaseSync) throw new Error("node:sqlite không có trong Node " + process.version + " (cần Node 22.5 trở lên): " + (sqliteError?.message ?? ""));
    return new DatabaseSync(file, { readOnly: true });
}

function withDb(file, fn) {
    const db = openDb(file);
    try { return fn(db); } finally { db.close(); }
}

// ───────────────────────────── Claude Code (~/.claude/projects/**.jsonl)

const claude = {
    source: "claude_code",
    label: "Claude Code",
    root: path.join(HOME, ".claude", "projects"),
    cache: new Map(),
    exists() { return fs.existsSync(this.root); },
    files() {
        const out = [];
        for (const project of fs.readdirSync(this.root, { withFileTypes: true })) {
            if (!project.isDirectory()) continue;
            const dir = path.join(this.root, project.name);
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(path.join(dir, entry.name));
                else if (entry.isDirectory()) {
                    const sub = path.join(dir, entry.name, "subagents");
                    try {
                        for (const f of fs.readdirSync(sub)) if (f.endsWith(".jsonl")) out.push(path.join(sub, f));
                    } catch { /* no subagents */ }
                }
            }
        }
        return out;
    },
    /** Reads only the lines added since the last scan: these files only grow */
    scan(file, st) {
        let c = this.cache.get(file);
        if (!c || st.size < c.offset) c = { offset: 0, title: null, firstPrompt: null, cwd: null, created: null, count: 0 };
        if (st.size === c.offset) return c;
        const fd = fs.openSync(file, "r");
        let buf;
        try {
            buf = Buffer.alloc(st.size - c.offset);
            fs.readSync(fd, buf, 0, buf.length, c.offset);
        } finally { fs.closeSync(fd); }
        const end = buf.lastIndexOf(10);
        if (end < 0) return c;
        for (const line of buf.subarray(0, end).toString("utf8").split("\n")) {
            const head = line.slice(0, 400);
            const isUser = line.includes('"type":"user"');
            const isAsst = head.includes('"type":"assistant"') || (line.includes('"type":"assistant"') && line.includes('"message":{"model"'));
            if (isUser || isAsst) c.count++;
            if (line.includes('"type":"ai-title"')) {
                c.title = parseJson(line)?.aiTitle || c.title;
            } else if (isUser && (c.firstPrompt === null || c.cwd === null)) {
                const d = parseJson(line);
                if (!d) continue;
                c.cwd ??= d.cwd ?? null;
                c.created ??= isoMs(d.timestamp);
                if (c.firstPrompt === null && !d.isMeta) {
                    const t = userText(d.message?.content);
                    if (t && !t.startsWith("<")) c.firstPrompt = t.slice(0, 160);
                }
            }
        }
        c.offset += end + 1;
        this.cache.set(file, c);
        return c;
    },
    list() {
        const out = [];
        for (const file of this.files()) {
            let st, c;
            try { st = fs.statSync(file); c = this.scan(file, st); } catch { continue; }
            const rel = path.relative(this.root, file);
            const sub = file.includes(path.sep + "subagents" + path.sep);
            out.push({
                id: this.source + ":" + rel, source: this.source,
                title: (sub ? "↳ " : "") + (c.title || c.firstPrompt || path.basename(file)),
                cwd: c.cwd || rel.split(path.sep)[0], created: c.created ?? Math.round(st.ctimeMs),
                updated: Math.round(st.mtimeMs), count: c.count, subagent: sub,
            });
        }
        return out;
    },
    messages(raw, cursor) {
        const file = path.resolve(this.root, raw);
        if (!file.startsWith(this.root + path.sep) || !fs.existsSync(file)) throw new Error("Không tìm thấy session " + raw);
        const size = fs.statSync(file).size;
        let offset = Number(cursor) || 0;
        if (offset > size) offset = 0;
        const fd = fs.openSync(file, "r");
        let buf;
        try {
            buf = Buffer.alloc(size - offset);
            fs.readSync(fd, buf, 0, buf.length, offset);
        } finally { fs.closeSync(fd); }
        const end = buf.lastIndexOf(10);
        if (end < 0) return { messages: [], cursor: offset };
        const out = [];
        let pos = offset;
        for (const line of buf.subarray(0, end + 1).toString("utf8").split("\n")) {
            const lineOffset = pos;
            pos += Buffer.byteLength(line) + 1;
            if (!line) continue;
            const d = parseJson(line);
            if (d) out.push(...claudeLine(d, lineOffset));
        }
        return { messages: out, cursor: offset + end + 1 };
    },
    tailCursor(raw) {
        const file = path.resolve(this.root, raw);
        return Math.max(0, fs.statSync(file).size - 600_000);
    },
};

function userText(content) {
    if (typeof content === "string") return content;
    if (Array.isArray(content)) for (const b of content) if (b?.type === "text") return b.text;
    return null;
}

function toolResultText(c) {
    if (typeof c === "string") return c;
    if (Array.isArray(c)) return c.map((b) => b?.type === "text" ? b.text ?? "" : b?.type === "image" ? "[image]" : JSON.stringify(b).slice(0, 2000)).join("\n");
    return JSON.stringify(c);
}

function claudeLine(d, off) {
    if (d.type !== "user" && d.type !== "assistant") return [];
    const ts = isoMs(d.timestamp);
    const m = d.message ?? {};
    const content = m.content;
    const out = [];
    if (d.type === "user") {
        const role = d.isMeta ? "system" : "user";
        if (typeof content === "string") out.push(msg(off + ":0", ts, role, "text", content));
        else if (Array.isArray(content)) content.forEach((b, i) => {
            if (b?.type === "tool_result") out.push(msg(off + ":" + i, ts, "tool", b.is_error ? "error" : "tool_result", toolResultText(b.content), { name: b.tool_use_id }));
            else if (b?.type === "text") out.push(msg(off + ":" + i, ts, role, "text", b.text));
            else if (b?.type === "image") out.push(msg(off + ":" + i, ts, "user", "text", "[image]"));
        });
        return out;
    }
    const model = m.model;
    const u = m.usage;
    const tokens = u ? { in: u.input_tokens ?? null, out: u.output_tokens ?? null, cacheRead: u.cache_read_input_tokens ?? null } : undefined;
    (Array.isArray(content) ? content : []).forEach((b, i) => {
        if (b?.type === "text") out.push(msg(off + ":" + i, ts, "assistant", "text", b.text, { model, tokens }));
        else if (b?.type === "thinking" && b.thinking) out.push(msg(off + ":" + i, ts, "assistant", "thinking", b.thinking, { model }));
        else if (b?.type === "tool_use") out.push(msg(off + ":" + i, ts, "assistant", "tool_use", b.input, { name: b.name, model, tokens }));
    });
    return out;
}

// ───────────────────────────── Enconvo (message_manager SQLite)

const enconvoChats = {
    source: "enconvo",
    label: "Enconvo",
    db: path.join(HOME, ".config", "enconvo", ".support", "message_manager", "db"),
    exists() { return fs.existsSync(this.db); },
    list() {
        const rows = withDb(this.db, (db) => db.prepare(`
            SELECT sessionId sid, MIN(created_at) c, MAX(updated_at) u, COUNT(*) n,
                   MAX(extensionName) ext, MAX(commandName) cmd, MAX(commandTitle) ct,
                   (SELECT content FROM chat_messages m2 WHERE m2.sessionId = m.sessionId
                      AND m2.role = 'user' AND m2.deleted_at IS NULL ORDER BY id LIMIT 1) firstUser
            FROM chat_messages m WHERE deleted_at IS NULL AND sessionId IS NOT NULL
            GROUP BY sessionId`).all());
        return rows.map((r) => {
            let title = null;
            const arr = parseJson(r.firstUser ?? "[]", null);
            if (arr === null) title = r.firstUser;
            else title = (Array.isArray(arr) ? arr : [arr]).find((b) => b?.type === "text")?.text ?? null;
            return {
                id: this.source + ":" + r.sid, source: "enconvo/" + (r.cmd || r.ext),
                title: String(title || r.ct || r.sid).slice(0, 160), cwd: r.ext + "/" + r.cmd,
                created: sqlUtcMs(r.c), updated: sqlUtcMs(r.u), count: r.n,
            };
        });
    },
    messages(raw, cursor) {
        // Rows change in place while a tool runs, so the cursor is the newest updated_at and the page replaces by uid
        const rows = withDb(this.db, (db) => cursor
            ? db.prepare("SELECT * FROM chat_messages WHERE sessionId = ? AND deleted_at IS NULL AND updated_at >= ? ORDER BY id").all(raw, cursor)
            : db.prepare("SELECT * FROM chat_messages WHERE sessionId = ? AND deleted_at IS NULL ORDER BY id").all(raw));
        const out = [];
        let next = cursor || null;
        for (const r of rows) {
            if (!next || (r.updated_at ?? "") > next) next = r.updated_at;
            const ts = sqlUtcMs(r.created_at);
            let arr = parseJson(r.content ?? "[]", null);
            if (arr === null) arr = [{ type: "text", text: r.content }];
            if (!Array.isArray(arr)) arr = [arr];
            arr.forEach((b, i) => {
                const uid = r.id + ":" + i;
                if (b?.type === "text") out.push(msg(uid, ts, r.role, "text", b.text));
                else if (b?.type === "thinking") out.push(msg(uid, ts, r.role, "thinking", b.thinkingContent));
                else if (b?.type === "error") out.push(msg(uid, ts, "system", "error", b.text));
                else if (b?.type === "flow_step") {
                    out.push(msg(uid, ts, "assistant", "tool_use", parseJson(b.flowParams, b.flowParams), { name: b.flowName + (b.flowRunStatus ? " [" + b.flowRunStatus + "]" : "") }));
                    if (b.flowResults && b.flowResults !== "[]" && b.flowResults !== "null") {
                        const res = parseJson(b.flowResults, b.flowResults);
                        const text = Array.isArray(res) ? res.map(flowResultText).join("\n") : res;
                        out.push(msg(uid + "r", ts, "tool", "tool_result", text, { name: b.flowName }));
                    }
                } else if (b?.type === "context") out.push(msg(uid, ts, r.role, "text", "[context] " + JSON.stringify(b.items).slice(0, 2000)));
            });
        }
        return { messages: out, cursor: next };
    },
};

function flowResultText(x) {
    if (typeof x === "string") return x;
    for (const k of ["text", "content", "output"]) if (typeof x?.[k] === "string") return x[k];
    return JSON.stringify(x);
}

// ───────────────────────────── opencode (~/.local/share/opencode/opencode.db)

const opencode = {
    source: "opencode",
    label: "opencode",
    db: path.join(HOME, ".local", "share", "opencode", "opencode.db"),
    exists() { return fs.existsSync(this.db); },
    list() {
        return withDb(this.db, (db) => {
            const counts = new Map(db.prepare("SELECT session_id s, COUNT(*) n FROM session_message WHERE type IN ('user','assistant') GROUP BY session_id").all().map((r) => [r.s, r.n]));
            return db.prepare("SELECT id, title, directory, time_created, time_updated, parent_id FROM session_v2").all().map((r) => ({
                id: this.source + ":" + r.id, source: this.source,
                title: (r.parent_id ? "↳ " : "") + String(r.title || r.id).slice(0, 160), cwd: r.directory,
                created: r.time_created, updated: r.time_updated, count: counts.get(r.id) ?? 0, subagent: Boolean(r.parent_id),
            }));
        });
    },
    messages(raw, cursor) {
        const since = Number(cursor) || 0;
        const { msgs, parts } = withDb(this.db, (db) => ({
            msgs: db.prepare("SELECT id, type, time_created, time_updated, data FROM session_message WHERE session_id = ? AND type IN ('user','assistant') ORDER BY seq").all(raw),
            parts: db.prepare("SELECT message_id, ordinal, type, time_updated, data FROM session_part WHERE session_id = ? ORDER BY message_id, ordinal").all(raw),
        }));
        const byMsg = new Map();
        for (const p of parts) { if (!byMsg.has(p.message_id)) byMsg.set(p.message_id, []); byMsg.get(p.message_id).push(p); }
        const out = [];
        let next = since;
        for (const m of msgs) {
            const mp = byMsg.get(m.id) ?? [];
            const latest = Math.max(m.time_updated, ...mp.map((p) => p.time_updated));
            next = Math.max(next, latest);
            if (latest < since) continue;
            const d = parseJson(m.data, {});
            const ts = m.time_created;
            if (m.type === "user") { out.push(msg(m.id + ":u", ts, "user", "text", d.text ?? d)); continue; }
            const model = d.model?.id;
            const tokens = d.tokens ? { in: d.tokens.input ?? null, out: d.tokens.output ?? null } : undefined;
            for (const p of mp) {
                const pd = parseJson(p.data, {});
                const uid = m.id + ":" + p.ordinal;
                if (p.type === "text") out.push(msg(uid, ts, "assistant", "text", pd.text, { model, tokens }));
                else if (p.type === "reasoning") out.push(msg(uid, ts, "assistant", "thinking", pd.text, { model }));
                else out.push(msg(uid, ts, "assistant", "tool_use", pd, { name: pd.tool || p.type }));
            }
            (d.content ?? []).forEach((c, i) => { if (c?.text) out.push(msg(m.id + ":c" + i, ts, "assistant", "text", c.text, { model, tokens })); });
        }
        return { messages: out, cursor: next };
    },
};

// ───────────────────────────── Antigravity (~/.gemini/antigravity-cli, protobuf without a schema)

const STEP_ROLE = { 14: ["user", "text"], 15: ["assistant", "text"], 132: ["assistant", "tool_use"] };
const ID_RE = /^[\w\-$.:/+=]{16,}$/;
const utf8 = new TextDecoder("utf-8", { fatal: true });

function varint(b, i) {
    let r = 0, s = 0;
    for (;;) {
        if (i >= b.length) throw new RangeError("eof");
        const x = b[i++];
        r += (x & 0x7f) * 2 ** s;
        if (!(x & 0x80)) return [r, i];
        s += 7;
        if (s > 63) throw new RangeError("varint");
    }
}

const looksText = (t) => {
    if (t.length < 3) return false;
    let ok = 0;
    for (const ch of t) if (ch === "\n" || ch === "\t" || !/[\p{Cc}\p{Cs}�]/u.test(ch)) ok++;
    if (ok / [...t].length < 0.97) return false;
    return !(ID_RE.test(t) && !t.includes(" "));
};
/** Human text: spaces, and no control bytes besides newline, tab and return */
const isNatural = (t) => !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(t) && (t.split(" ").length - 1) >= Math.max(1, Math.floor(t.length / 40));

/** Walks protobuf fields and keeps the length-delimited ones that read as text */
function protoStrings(buf, depth = 0, out = []) {
    let i = 0;
    while (i < buf.length) {
        let key;
        [key, i] = varint(buf, i);
        const wt = key & 7;
        if (wt === 0) [, i] = varint(buf, i);
        else if (wt === 1) i += 8;
        else if (wt === 5) i += 4;
        else if (wt === 2) {
            let len;
            [len, i] = varint(buf, i);
            if (i + len > buf.length) throw new RangeError("len");
            const chunk = buf.subarray(i, i + len);
            i += len;
            let nested = null;
            if (depth < 12 && len > 1) {
                try { nested = protoStrings(chunk, depth + 1, []); } catch { nested = null; }
            }
            let text = null;
            try { text = utf8.decode(chunk); } catch { /* binary */ }
            const natural = text !== null && looksText(text) && isNatural(text);
            if (nested !== null && !natural) out.push(...nested);
            else if (text !== null && looksText(text)) out.push(text);
        } else throw new RangeError("wiretype");
        if (i > buf.length) throw new RangeError("overrun");
    }
    return out;
}

const antigravity = {
    source: "antigravity",
    label: "Antigravity",
    root: path.join(HOME, ".gemini", "antigravity-cli"),
    exists() { return fs.existsSync(path.join(this.root, "conversations")); },
    prompts() {
        const titles = new Map();
        const cwd = new Map();
        try {
            for (const line of fs.readFileSync(path.join(this.root, "history.jsonl"), "utf8").split("\n")) {
                const d = parseJson(line);
                if (d?.conversationId && d.display && !titles.has(d.conversationId)) {
                    titles.set(d.conversationId, String(d.display).slice(0, 160));
                    cwd.set(d.conversationId, d.workspace);
                }
            }
        } catch { /* no history */ }
        return { titles, cwd };
    },
    list() {
        const { titles, cwd } = this.prompts();
        const dir = path.join(this.root, "conversations");
        const out = [];
        for (const f of fs.readdirSync(dir)) {
            if (!f.endsWith(".db")) continue;
            const cid = f.slice(0, -3);
            let st;
            try { st = fs.statSync(path.join(dir, f)); } catch { continue; }
            let upd = st.mtimeMs;
            try { upd = Math.max(upd, fs.statSync(path.join(dir, f + "-wal")).mtimeMs); } catch { /* no wal */ }
            out.push({
                id: this.source + ":" + cid, source: this.source, title: titles.get(cid) || cid,
                cwd: cwd.get(cid) || "", created: Math.round(st.ctimeMs), updated: Math.round(upd), count: null,
            });
        }
        return out;
    },
    file(raw) {
        if (!/^[\w-]+$/.test(raw)) throw new Error("Mã session không hợp lệ: " + raw);
        const file = path.join(this.root, "conversations", raw + ".db");
        if (!fs.existsSync(file)) throw new Error("Không tìm thấy session " + raw);
        return file;
    },
    messages(raw, cursor) {
        const file = this.file(raw);
        // The last step may still change, so it is read again on the next call
        const start = Math.max((Number(cursor) || 0) - 1, 0);
        const ts = Math.round(fs.statSync(file).mtimeMs);
        const rows = withDb(file, (db) => db.prepare("SELECT idx, step_type, step_payload FROM steps WHERE idx >= ? ORDER BY idx").all(start));
        const out = [];
        let last = start;
        for (const r of rows) {
            last = r.idx + 1;
            let strings = [];
            try { strings = protoStrings(r.step_payload ? Buffer.from(r.step_payload) : Buffer.alloc(0)); } catch { strings = []; }
            strings = strings.filter((s) => s.length > 2 && s !== "sessionID");
            if (!strings.length) continue;
            const [role, kind] = STEP_ROLE[r.step_type] ?? ["system", "text"];
            out.push(msg(r.idx, ts, role, kind, strings.join("\n"), { name: "step " + r.step_type }));
        }
        return { messages: out, cursor: last };
    },
    tailCursor(raw, n) {
        const max = withDb(this.file(raw), (db) => db.prepare("SELECT MAX(idx) m FROM steps").get()?.m ?? 0);
        return Math.max(0, max - n);
    },
};

const ADAPTERS = [claude, enconvoChats, opencode, antigravity];
const adapterFor = (id) => {
    const at = String(id ?? "").indexOf(":");
    const adapter = ADAPTERS.find((a) => a.source === String(id).slice(0, at));
    if (!adapter) throw new Error("Không rõ session: " + id);
    return [adapter, String(id).slice(at + 1)];
};

// ───────────────────────────── state

let listCache = { at: 0, sessions: [], failures: [] };

/** Every session of every source, newest first; a source that fails is named and the others still come */
function allSessions(maxAgeMs = 3000) {
    if (Date.now() - listCache.at < maxAgeMs) return listCache;
    const sessions = [];
    const failures = [];
    for (const a of ADAPTERS) {
        if (!a.exists()) continue; // not installed on this computer: nothing to show, not a failure
        try { sessions.push(...a.list()); } catch (error) {
            failures.push({ source: a.label, error: String(error?.message ?? error).slice(0, 300), kind: "other", since: new Date().toISOString() });
        }
    }
    sessions.sort((x, y) => (y.updated ?? 0) - (x.updated ?? 0));
    listCache = { at: Date.now(), sessions, failures };
    return listCache;
}

function sourceCounts(sessions) {
    const counts = {};
    for (const s of sessions) {
        counts[s.source] = (counts[s.source] ?? 0) + 1;
        const root = s.source.split("/")[0];
        if (root !== s.source) counts[root] = (counts[root] ?? 0) + 1;
    }
    return counts;
}

/** The sessions the page lists: filtered by source, words and subagents */
function sessionState(args = {}) {
    const { sessions, failures } = allSessions();
    const source = String(args.source ?? "");
    const q = String(args.q ?? "").toLowerCase();
    const limit = Math.min(Math.max(Number(args.limit) || 300, 1), 1000);
    const matched = sessions.filter((s) =>
        (!source || s.source === source || s.source.startsWith(source + "/"))
        && (!q || String(s.title).toLowerCase().includes(q) || String(s.cwd).toLowerCase().includes(q))
        && (args.subagents || !s.subagent));
    return {
        updatedAt: new Date(listCache.at).toISOString(),
        items: matched.slice(0, limit),
        total: matched.length,
        sources: sourceCounts(sessions),
        failures,
        filter: { source, q, subagents: Boolean(args.subagents) },
    };
}

function sessionText(state) {
    const lines = state.items.slice(0, 80).map((s) => `${new Date(s.updated).toISOString()} | ${s.id} | ${s.source} | ${s.count ?? "?"} msg | ${s.title} | ${s.cwd}`);
    return JSON.stringify({ total: state.total, sources: state.sources, failures: state.failures }) + "\nNewest sessions (updated | id | source | messages | title | folder):\n" + lines.join("\n");
}

function messagesText(id, messages) {
    let size = 0;
    const lines = [];
    for (const m of [...messages].reverse()) {
        const line = `[${m.ts ? new Date(m.ts).toISOString() : "?"}] ${m.role}/${m.kind}${m.name ? " " + m.name : ""}: ${m.text.slice(0, 4000)}`;
        if (size + line.length > AGENT_TEXT) break;
        lines.unshift(line);
        size += line.length;
    }
    return `Session ${id}: ${messages.length} blocks${lines.length < messages.length ? `, newest ${lines.length} shown` : ""}\n` + lines.join("\n");
}

/** Most bytes of blocks one answer to the page carries: a bigger answer fails on its way through Enconvo (502) */
const PAGE_BYTES = 1_500_000;

/** Keeps the newest blocks that fit in PAGE_BYTES and says how many older ones were left out */
function fit(messages) {
    let size = 0;
    let i = messages.length;
    while (i > 0) {
        const n = JSON.stringify(messages[i - 1]).length + 1;
        if (size + n > PAGE_BYTES) break;
        size += n;
        i--;
    }
    return { messages: i > 0 ? messages.slice(i) : messages, omitted: i };
}

function feed(minutes = 60, nsessions = 15) {
    const cutoff = Date.now() - minutes * 60_000;
    const active = allSessions().sessions.filter((s) => (s.updated ?? 0) >= cutoff).slice(0, nsessions);
    const items = [];
    const failures = [];
    for (const s of active) {
        try {
            const [a, raw] = adapterFor(s.id);
            const { messages } = a.messages(raw, a.tailCursor ? a.tailCursor(raw, 30) : null);
            for (const m of messages.slice(-30)) items.push({ ...m, session: { id: s.id, title: s.title, source: s.source } });
        } catch (error) {
            failures.push({ source: s.source + ": " + s.title, error: String(error?.message ?? error).slice(0, 300), kind: "other" });
        }
    }
    items.sort((x, y) => (x.ts ?? 0) - (y.ts ?? 0));
    const kept = fit(items.slice(-300));
    return { minutes, sessions: active.length, messages: kept.messages, omitted: kept.omitted, failures };
}

// ───────────────────────────── tools

const SESSION_ARGS = {
    source: { type: "string", description: "Only this source: claude_code, enconvo, enconvo/<agent> (e.g. enconvo/main), opencode or antigravity. Empty for all." },
    q: { type: "string", description: "Only sessions whose title or folder contains these words (case-insensitive)." },
    subagents: { type: "boolean", description: "Include subagent sessions (titles starting with ↳). Default false." },
    limit: { type: "integer", minimum: 1, maximum: 1000, description: "Most sessions to answer, newest first. Default 300." },
};

const TOOLS = [
    {
        name: "open_space",
        title: SERVER.title,
        description: "Open " + SERVER.title + ".",
        inputSchema: { type: "object", properties: {} },
        ...(iconUrl() ? { icons: [{ src: iconUrl() }] } : {}),
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        _meta: {
            ui: { resourceUri: VIEW_URI, visibility: ["app"] },
            "openai/ui": { entrypoints: [{ type: "global" }] },
            "enconvo/tileColor": "indigo",
        },
        run: async () => ({ text: SERVER.title + " is open.", data: sessionState() }),
    },
    {
        name: "refresh",
        title: "Refresh " + SERVER.title,
        description: "Read every agent's session files on this computer again and answer the session list: total, counts per source, the newest sessions with id, source, message count, title and folder, and any source that failed to read with why.",
        inputSchema: { type: "object", properties: SESSION_ARGS },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        _meta: { ui: { visibility: ["model", "app"] } },
        run: async (args) => {
            listCache.at = 0;
            const state = sessionState(args);
            return { text: sessionText(state), data: state };
        },
    },
    {
        name: "get_data",
        title: SERVER.title,
        description: "The agent sessions on this computer (Claude Code, Enconvo agents, opencode, Antigravity), newest first: total, counts per source, and each session's id, source, message count, last update, title and folder, plus sources that failed to read. Read-only. Pass a session's id to get_messages to read its requests and responses.",
        inputSchema: { type: "object", properties: SESSION_ARGS },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        _meta: { ui: { visibility: ["model", "app"] } },
        run: async (args) => {
            const state = sessionState(args);
            return { text: sessionText(state), data: state };
        },
    },
    {
        name: "get_messages",
        title: "Session messages",
        description: "The requests and responses of one session, oldest first: each block has role (user, assistant, tool, system), kind (text, thinking, tool_use, tool_result, error), time, tool name, model and tokens when known, and its text. A long session answers its newest blocks and omitted, the count of older ones left out. Pass cursor from the previous answer to get only what is new. Read-only.",
        inputSchema: {
            type: "object",
            properties: {
                id: { type: "string", description: "The session's id as get_data answers it, e.g. claude_code:<project>/<uuid>.jsonl" },
                cursor: { type: ["string", "number", "null"], description: "The cursor from the previous answer; leave out for the whole session." },
            },
            required: ["id"],
        },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        _meta: { ui: { visibility: ["model", "app"] } },
        run: async (args) => {
            const [a, raw] = adapterFor(args.id);
            const result = a.messages(raw, args.cursor ?? null);
            const kept = fit(result.messages);
            return { text: messagesText(args.id, result.messages), data: { id: args.id, cursor: result.cursor, messages: kept.messages, omitted: kept.omitted } };
        },
    },
    {
        name: "get_feed",
        title: "Live feed",
        description: "The newest request and response blocks across every session active in the last minutes (default 60), merged by time, each with its session's id, title and source. Read-only.",
        inputSchema: {
            type: "object",
            properties: {
                minutes: { type: "integer", minimum: 1, maximum: 1440, description: "How far back a session's last activity may be, in minutes. Default 60." },
                sessions: { type: "integer", minimum: 1, maximum: 40, description: "Most active sessions to include. Default 15." },
            },
        },
        annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
        _meta: { ui: { visibility: ["model", "app"] } },
        run: async (args) => {
            const data = feed(Number(args.minutes) || 60, Number(args.sessions) || 15);
            const text = `${data.sessions} active sessions in the last ${data.minutes} min\n` + data.messages.slice(-120).map((m) =>
                `[${m.ts ? new Date(m.ts).toISOString() : "?"}] (${m.session.source}: ${m.session.title.slice(0, 60)}) ${m.role}/${m.kind}${m.name ? " " + m.name : ""}: ${m.text.slice(0, 400)}`).join("\n");
            return { text: text.slice(-AGENT_TEXT), data };
        },
    },
];

// ───────────────────────────── MCP plumbing

function viewHtml() {
    return fs.readFileSync(path.join(HERE, "view.html"), "utf8");
}

async function reply(method, params) {
    switch (method) {
        case "initialize": {
            const asked = params?.protocolVersion;
            return {
                protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
                capabilities: { tools: {}, resources: {} },
                serverInfo: SERVER,
                instructions: SERVER.title + " shows every agent session on this computer. get_data lists sessions, get_messages reads one, get_feed shows what is happening now.",
            };
        }
        case "ping":
            return {};
        case "tools/list":
            return { tools: TOOLS.map(({ run, ...tool }) => tool) };
        case "tools/call": {
            const tool = TOOLS.find((entry) => entry.name === params?.name);
            if (!tool) throw { code: -32602, message: "Unknown tool: " + params?.name };
            try {
                const result = await tool.run(params.arguments ?? {});
                return { content: [{ type: "text", text: result.text }], structuredContent: result.data };
            } catch (error) {
                return { content: [{ type: "text", text: String(error?.message ?? error) }], isError: true };
            }
        }
        case "resources/list":
            return { resources: [{ uri: VIEW_URI, name: SERVER.title, mimeType: VIEW_MIME }] };
        case "resources/templates/list":
            return { resourceTemplates: [] };
        case "resources/read":
            if (params?.uri !== VIEW_URI) throw { code: -32002, message: "Unknown resource: " + params?.uri };
            return { contents: [{ uri: VIEW_URI, mimeType: VIEW_MIME, text: viewHtml(), _meta: { ui: { prefersBorder: false } } }] };
        default:
            throw { code: -32601, message: "Method not found: " + method };
    }
}

const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");

let pending = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
    pending += chunk;
    let end;
    while ((end = pending.indexOf("\n")) !== -1) {
        const line = pending.slice(0, end).trim();
        pending = pending.slice(end + 1);
        if (line) handle(line);
    }
});

async function handle(line) {
    let request;
    try { request = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: "Parse error" } }); }
    if (request.id === undefined || request.id === null) return;
    try {
        send({ id: request.id, result: await reply(request.method, request.params) });
    } catch (error) {
        send({ id: request.id, error: { code: error.code ?? -32603, message: error.message ?? String(error) } });
    }
}
