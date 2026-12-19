#!/usr/bin/env node
// Reusable local proof for Brimfall's Bunny Storage mode (`src/lib/bunny.ts` and
// `/api/bunny/object`). Boots an in-memory fake Bunny Edge Storage server and a
// local Brimfall production build on ephemeral ports, then exercises sign-in,
// bucket listing, signed upload + CSRF/signature rejection, folder creation
// (marker hidden), listing/search, metadata/text preview, unauthenticated
// signed share links (CSP sandbox + Range), copy, conflict check, folder move, usage
// stats, and file/folder deletion.
//
// Side effects: none (ephemeral ports, in-memory storage, processes killed on exit).
// Prerequisite: `npm run build` already completed.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ZONE = "media";
const ZONE_PASS = "bunny-test-zone-password";
const DASH_PASS = "dash-test-password";
const SECRET = "0123456789abcdef0123456789abcdef0123456789abcdef";

/** In-memory Bunny Edge Storage map: key ("a/b.txt") -> { bytes: Buffer, ct: string, mtime: string } */
const store = new Map();

function bunnyNow() {
  return new Date().toISOString().replace("Z", "");
}

function startFakeBunny() {
  const srv = http.createServer(async (req, res) => {
    if (req.headers["accesskey"] !== ZONE_PASS) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ HttpCode: 401, Message: "Unauthorized" }));
      return;
    }
    const u = new URL(req.url, "http://127.0.0.1");
    const decoded = u.pathname
      .split("/")
      .slice(1)
      .map(decodeURIComponent);
    const zone = decoded[0];
    if (zone !== ZONE) {
      res.writeHead(404);
      res.end("Unknown zone");
      return;
    }
    const rel = decoded.slice(1).join("/");

    if (req.method === "GET" && (rel === "" || rel.endsWith("/"))) {
      const prefix = rel;
      const dirs = new Set();
      const out = [];
      for (const [k, v] of store.entries()) {
        if (!k.startsWith(prefix)) continue;
        const rest = k.slice(prefix.length);
        if (!rest) continue;
        const slash = rest.indexOf("/");
        if (slash === -1) {
          out.push({
            Guid: `g-${k}`,
            StorageZoneName: ZONE,
            Path: `/${ZONE}/${prefix}`,
            ObjectName: rest,
            Length: v.bytes.length,
            LastChanged: v.mtime,
            IsDirectory: false,
          });
        } else {
          const dirName = rest.slice(0, slash);
          if (!dirs.has(dirName)) {
            dirs.add(dirName);
            out.push({
              Guid: `d-${dirName}`,
              StorageZoneName: ZONE,
              Path: `/${ZONE}/${prefix}`,
              ObjectName: dirName,
              Length: 0,
              LastChanged: v.mtime,
              IsDirectory: true,
            });
          }
        }
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(out));
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && rel && !rel.endsWith("/")) {
      const obj = store.get(rel);
      if (!obj) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      const range = req.headers["range"];
      if (range) {
        const m = /^bytes=(\d+)-(\d*)$/.exec(range);
        if (m) {
          const start = Number(m[1]);
          if (obj.bytes.length === 0 || start >= obj.bytes.length) {
            res.writeHead(416, { "content-range": `bytes */${obj.bytes.length}` });
            res.end();
            return;
          }
          const end = Math.min(m[2] ? Number(m[2]) : obj.bytes.length - 1, obj.bytes.length - 1);
          const slice = obj.bytes.subarray(start, end + 1);
          res.writeHead(206, {
            "content-type": obj.ct,
            "content-length": String(slice.length),
            "content-range": `bytes ${start}-${end}/${obj.bytes.length}`,
            "accept-ranges": "bytes",
          });
          res.end(req.method === "HEAD" ? undefined : slice);
          return;
        }
      }
      res.writeHead(200, {
        "content-type": obj.ct,
        "content-length": String(obj.bytes.length),
        "accept-ranges": "bytes",
      });
      res.end(req.method === "HEAD" ? undefined : obj.bytes);
      return;
    }

    if (req.method === "PUT" && rel && !rel.endsWith("/")) {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      store.set(rel, {
        bytes: Buffer.concat(chunks),
        ct: req.headers["content-type"] || "application/octet-stream",
        mtime: bunnyNow(),
      });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ HttpCode: 201, Message: "File uploaded." }));
      return;
    }

    if (req.method === "DELETE" && rel) {
      if (rel.endsWith("/")) {
        for (const k of [...store.keys()]) if (k.startsWith(rel)) store.delete(k);
      } else {
        store.delete(rel);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ HttpCode: 200, Message: "Deleted." }));
      return;
    }

    res.writeHead(400);
    res.end("Unhandled");
  });

  return new Promise((resolve) => {
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = s.address().port;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function resolveDeferred(base, cookie, res) {
  let body = await res.json();
  while (body && body.jobId) {
    await new Promise((r) => setTimeout(r, 80));
    const jr = await fetch(`${base}/api/jobs?id=${encodeURIComponent(body.jobId)}`, {
      headers: { Cookie: cookie },
    });
    const j = await jr.json();
    if (j.status === "done") return j.result;
    if (j.status === "error") throw new Error(`Job failed: ${j.error}`);
  }
  return body;
}

const bunny = await startFakeBunny();
const bunnyPort = bunny.address().port;
const appPort = await freePort();
const BASE = `http://127.0.0.1:${appPort}`;

const proc = spawn(path.join(ROOT, "node_modules/.bin/next"), ["start", "-H", "127.0.0.1", "-p", String(appPort)], {
  cwd: ROOT,
  env: {
    ...process.env,
    NODE_ENV: "production",
    DASHBOARD_PASSWORD: DASH_PASS,
    SESSION_SECRET: SECRET,
    B2_KEY_ID: "",
    B2_APP_KEY: "",
    S3_ENDPOINT: "",
    BUNNY_STORAGE_ZONE: ZONE,
    BUNNY_STORAGE_PASSWORD: ZONE_PASS,
    BUNNY_STORAGE_ENDPOINT: `http://127.0.0.1:${bunnyPort}`,
    CDN_URLS: `${ZONE}=https://media.example.cdn`,
  },
  stdio: ["ignore", "pipe", "pipe"],
});

try {
  // Wait for /api/health
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) {
        ready = true;
        break;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.ok(ready, "Brimfall server did not become healthy");

  // 1. Sign in
  const login = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: BASE },
    body: JSON.stringify({ password: DASH_PASS }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")?.split(";")[0] ?? "";
  assert.ok(cookie.startsWith("bf_session="));

  // 2. Account & buckets
  const acc = await (await fetch(`${BASE}/api/account`, { headers: { Cookie: cookie } })).json();
  assert.equal(acc.native, false);
  assert.equal(acc.provider, "bunny");
  assert.deepEqual(acc.problems, []);

  const bks = await (await fetch(`${BASE}/api/buckets`, { headers: { Cookie: cookie } })).json();
  assert.equal(bks.buckets.length, 1);
  assert.equal(bks.buckets[0].name, ZONE);
  assert.equal(bks.buckets[0].cdnUrl, "https://media.example.cdn");

  // 3. Create folder & verify marker is hidden
  const mk = await fetch(`${BASE}/api/objects/folder`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie, Origin: BASE },
    body: JSON.stringify({ bucket: ZONE, key: "docs/2026" }),
  });
  assert.equal(mk.status, 200);

  const emptyDir = await (
    await fetch(`${BASE}/api/objects?bucket=${ZONE}&prefix=${encodeURIComponent("docs/2026/")}`, {
      headers: { Cookie: cookie },
    })
  ).json();
  assert.deepEqual(emptyDir.files, []);

  // 4. Init upload + test CSRF & tampered signature rejection + PUT upload
  const initRes = await (
    await fetch(`${BASE}/api/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: BASE },
      body: JSON.stringify({ action: "init", bucket: ZONE, key: "docs/2026/hello.txt", size: 17, contentType: "text/plain" }),
    })
  ).json();
  assert.equal(initRes.mode, "single");
  assert.ok(initRes.url.startsWith("/api/bunny/object?"));

  const csrfPut = await fetch(`${BASE}${initRes.url}`, {
    method: "PUT",
    headers: { "Content-Type": "text/plain", "Sec-Fetch-Site": "cross-site" },
    body: "blocked",
  });
  assert.equal(csrfPut.status, 403);

  const badSigPut = await fetch(`${BASE}${initRes.url}tampered`, {
    method: "PUT",
    headers: { "Content-Type": "text/plain", Origin: BASE },
    body: "blocked",
  });
  assert.equal(badSigPut.status, 403);

  const okPut = await fetch(`${BASE}${initRes.url}`, {
    method: "PUT",
    headers: { "Content-Type": "text/plain", Origin: BASE },
    body: "hello from bunny!",
  });
  assert.equal(okPut.status, 200);

  // Large single PUT (> Next's 10 MB proxy body cap) streams through intact.
  const BIG = 12 * 1024 * 1024;
  const bigInit = await (
    await fetch(`${BASE}/api/upload`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: BASE },
      body: JSON.stringify({ action: "init", bucket: ZONE, key: "big/blob.bin", size: BIG, contentType: "application/octet-stream" }),
    })
  ).json();
  assert.equal(bigInit.mode, "single");
  const bigPut = await fetch(`${BASE}${bigInit.url}`, {
    method: "PUT",
    headers: { "Content-Type": "application/octet-stream", Origin: BASE },
    body: Buffer.alloc(BIG, 7),
  });
  assert.equal(bigPut.status, 200);
  assert.equal(store.get("big/blob.bin")?.bytes.length, BIG);
  store.delete("big/blob.bin");

  // 5. List, search, info & text preview
  const listed = await (
    await fetch(`${BASE}/api/objects?bucket=${ZONE}&prefix=${encodeURIComponent("docs/2026/")}`, {
      headers: { Cookie: cookie },
    })
  ).json();
  assert.equal(listed.files.length, 1);
  assert.equal(listed.files[0].name, "hello.txt");
  assert.equal(listed.files[0].size, 17);
  assert.equal(listed.files[0].url, "https://media.example.cdn/docs/2026/hello.txt");

  const info = await (
    await fetch(`${BASE}/api/objects/info?bucket=${ZONE}&key=${encodeURIComponent("docs/2026/hello.txt")}`, {
      headers: { Cookie: cookie },
    })
  ).json();
  assert.equal(info.size, 17);
  assert.deepEqual(info.versions, []);

  const txt = await (
    await fetch(`${BASE}/api/objects/text?bucket=${ZONE}&key=${encodeURIComponent("docs/2026/hello.txt")}`, {
      headers: { Cookie: cookie },
    })
  ).json();
  assert.equal(txt.text, "hello from bunny!");

  // 6. Signed share link works WITHOUT session cookie, supports Range, and sets sandbox CSP
  const share = await (
    await fetch(`${BASE}/api/objects/url?bucket=${ZONE}&key=${encodeURIComponent("docs/2026/hello.txt")}&expires=3600&download=1`, {
      headers: { Cookie: cookie },
    })
  ).json();
  const dl = await fetch(`${BASE}${share.url}`, { headers: { Range: "bytes=0-4" } });
  assert.equal(dl.status, 206);
  assert.equal(await dl.text(), "hello");
  assert.ok(dl.headers.get("content-security-policy")?.includes("sandbox"));
  assert.equal(dl.headers.get("x-content-type-options"), "nosniff");
  assert.ok(dl.headers.get("content-disposition")?.includes("hello.txt"));
  assert.equal(dl.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.ok(dl.headers.get("content-security-policy")?.includes("frame-ancestors 'self'"));
  const loginPage = await fetch(`${BASE}/login`);
  assert.equal(loginPage.headers.get("x-frame-options"), "DENY");

  // PDFs skip `sandbox` (browsers will not open their PDF viewer in a sandboxed document).
  store.set("doc.pdf", { bytes: Buffer.from("%PDF-1.4\n"), ct: "application/pdf", mtime: bunnyNow() });
  const pdfUrl = await (
    await fetch(`${BASE}/api/objects/url?bucket=${ZONE}&key=doc.pdf&expires=60`, { headers: { Cookie: cookie } })
  ).json();
  const pdf = await fetch(`${BASE}${pdfUrl.url}`);
  assert.equal(pdf.status, 200);
  assert.equal(pdf.headers.get("content-security-policy"), "frame-ancestors 'self'");
  assert.equal(pdf.headers.get("x-content-type-options"), "nosniff");
  store.delete("doc.pdf");

  // 7. Copy, conflict check, move/rename, stats, delete
  const cpRes = await resolveDeferred(
    BASE,
    cookie,
    await fetch(`${BASE}/api/objects/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: BASE },
      body: JSON.stringify({ bucket: ZONE, copy: true, items: [{ from: "docs/2026/hello.txt", to: "docs/2026/copy.txt" }] }),
    }),
  );
  assert.equal(cpRes.copied, 1);

  const conflictRes = await resolveDeferred(
    BASE,
    cookie,
    await fetch(`${BASE}/api/objects/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: BASE },
      body: JSON.stringify({ bucket: ZONE, copy: false, overwrite: false, items: [{ from: "docs/2026/copy.txt", to: "docs/2026/hello.txt" }] }),
    }),
  );
  assert.equal(conflictRes.conflictCount, 1);

  // Folder move: copied files leave the source; the emptied source folder is removed.
  const moveRes = await resolveDeferred(
    BASE,
    cookie,
    await fetch(`${BASE}/api/objects/move`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: BASE },
      body: JSON.stringify({ bucket: ZONE, copy: false, items: [{ from: "docs/2026/", to: "archive/2026/" }] }),
    }),
  );
  assert.equal(moveRes.copied, 2);
  assert.ok(store.has("archive/2026/hello.txt") && store.has("archive/2026/copy.txt"));
  assert.ok(![...store.keys()].some((k) => k.startsWith("docs/2026/")));

  const stats = await resolveDeferred(
    BASE,
    cookie,
    await fetch(`${BASE}/api/stats?bucket=${ZONE}`, { headers: { Cookie: cookie } }),
  );
  assert.equal(stats.versionsScanned, false);
  assert.equal(stats.current.count, 2);
  assert.equal(stats.current.bytes, 34);

  const delRes = await resolveDeferred(
    BASE,
    cookie,
    await fetch(`${BASE}/api/objects`, {
      method: "DELETE",
      headers: { "Content-Type": "application/json", Cookie: cookie, Origin: BASE },
      body: JSON.stringify({ bucket: ZONE, keys: ["docs/", "archive/"], permanent: true }),
    }),
  );
  assert.equal(delRes.deleted, 2);
  assert.equal(store.size, 0);

  console.log("bunny-smoke: all checks passed");
} finally {
  proc.kill("SIGTERM");
  bunny.close();
}
