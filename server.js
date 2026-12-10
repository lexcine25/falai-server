/**
 * FalaAí — backend único para web e APK (conta única).
 *
 * Zero dependências externas: só módulos nativos do Node (>= 18).
 * - POST /api/register {name, email, password}  -> 201 {token, user}
 * - POST /api/login    {email, password}        -> 200 {token, user}
 * - POST /api/logout   (Bearer)                 -> 200 {ok:true}
 * - GET  /api/me       (Bearer)                 -> 200 {user, progress}
 * - POST /api/progress (Bearer) {progress}      -> 200 {progress}
 * - GET  /api/ranking                           -> 200 {ranking:[{name,xp,level}]}
 * - GET  /health                                -> 200 {ok:true}
 *
 * Senhas: scrypt com salt aleatório (nunca em texto puro).
 * Sessão: token aleatório de 32 bytes, válido por 30 dias.
 * Banco: arquivo JSON em ./data/falaai.json, salvo com escrita atómica
 * (ficheiro temporário + rename) e fila de escritas sequencial.
 * O frontend (public/index.html) é servido na mesma origem, por isso
 * o APK pode apontar para a URL publicada e usar a MESMA conta da web.
 */
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = parseInt(process.env.PORT || "3000", 10);
const HOST = process.env.HOST || "0.0.0.0";
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "falaai.json");
const PUBLIC_DIR = path.join(__dirname, "public");
const TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 dias

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DEFAULT_PROGRESS = {
  xp: 0, coins: 0, level: null, language: "en", minutes: 0,
  quizDone: false, lessonDone: false, swear: true, lunaPT: true,
  // Campos da v3.0 (APK/web atuais): estrelas, perguntas já respondidas,
  // voz (luna/leo), melhor combo, conversas concluídas e plano/onboarding.
  stars: { quiz: 0, lesson: 0, game: 0 },
  answered: { en: [], es: [], fr: [], it: [] },
  voicePersona: "luna", bestCombo: 0, talkDone: 0, onboarding: null,
};

// ---------- Banco (JSON) ----------
let db = { users: {}, sessions: {}, progress: {} };
let writeChain = Promise.resolve();

function loadDb() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(DATA_FILE)) {
      db = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      db.users = db.users || {};
      db.sessions = db.sessions || {};
      db.progress = db.progress || {};
    }
  } catch (e) {
    console.error("Não consegui ler o banco, começando vazio:", e.message);
    db = { users: {}, sessions: {}, progress: {} };
  }
}

function saveDb() {
  // Escritas sequenciais e atómicas: nunca dois writes ao mesmo tempo.
  writeChain = writeChain.then(() => {
    const tmp = DATA_FILE + ".tmp-" + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2), "utf8");
    fs.renameSync(tmp, DATA_FILE);
  }).catch((e) => console.error("Falha ao salvar o banco:", e.message));
  return writeChain;
}

// ---------- Senhas e tokens ----------
function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}
function newSalt() { return crypto.randomBytes(16).toString("hex"); }
function newToken() { return crypto.randomBytes(32).toString("hex"); }
function passwordValid(pw) {
  return typeof pw === "string" && pw.length >= 8 &&
    /[A-ZÀ-Þ]/.test(pw) && /[a-zà-ÿ]/.test(pw) && /[0-9]/.test(pw);
}
function firstName(full) {
  return String(full || "").trim().split(/\s+/)[0] || "Alex";
}
function publicUser(user) {
  return { name: user.name, email: user.email, createdAt: user.createdAt };
}
function clampStars(s) {
  const o = (s && typeof s === "object") ? s : {};
  const n = (v) => Math.max(0, Math.min(3, Math.floor(Number(v) || 0)));
  return { quiz: n(o.quiz), lesson: n(o.lesson), game: n(o.game) };
}
function clampAnswered(a) {
  const out = { en: [], es: [], fr: [], it: [] };
  if (a && typeof a === "object") {
    for (const l of ["en", "es", "fr", "it"]) {
      if (Array.isArray(a[l])) out[l] = a[l].filter((x) => typeof x === "string").slice(0, 500);
    }
  }
  return out;
}
function cleanProgress(p) {
  const src = { ...(p || {}) };
  // O frontend do APK usa `lang`; o da web usa `language`. Aceita os dois.
  if (src.language === undefined && src.lang) src.language = src.lang;
  const out = { ...DEFAULT_PROGRESS, ...src };
  out.xp = Math.max(0, Math.floor(Number(out.xp) || 0));
  out.coins = Math.max(0, Math.floor(Number(out.coins) || 0));
  out.minutes = Math.max(0, Math.floor(Number(out.minutes) || 0));
  out.language = ["en", "es", "fr", "it"].includes(out.language) ? out.language : "en";
  out.lang = out.language;
  out.quizDone = !!out.quizDone;
  out.lessonDone = !!out.lessonDone;
  out.swear = out.swear !== false;
  out.lunaPT = out.lunaPT !== false;
  out.level = out.level || null;
  out.stars = clampStars(out.stars);
  out.answered = clampAnswered(out.answered);
  out.voicePersona = out.voicePersona === "leo" ? "leo" : "luna";
  out.bestCombo = Math.max(0, Math.floor(Number(out.bestCombo) || 0));
  out.talkDone = Math.max(0, Math.floor(Number(out.talkDone) || 0));
  out.onboarding = (out.onboarding && typeof out.onboarding === "object") ? out.onboarding : null;
  return out;
}
function authEmail(req) {
  const h = req.headers.authorization || "";
  const m = /^Bearer\s+(\S+)$/.exec(h);
  if (!m) return null;
  const s = db.sessions[m[1]];
  if (!s) return null;
  if (Date.now() - s.createdAt > TOKEN_TTL_MS) { delete db.sessions[m[1]]; return null; }
  return s.email;
}

// ---------- HTTP ----------
function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on("end", () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch (e) { reject(new Error("JSON inválido")); }
    });
    req.on("error", reject);
  });
}

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".json": "application/json; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".ico": "image/x-icon" };

function serveStatic(req, res) {
  let urlPath = decodeURIComponent(req.url.split("?")[0]);
  if (urlPath === "/") urlPath = "/index.html";
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Não encontrado");
  }
  res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
  fs.createReadStream(file).pipe(res);
}

async function handleApi(req, res) {
  const url = req.url.split("?")[0];
  try {
    if (req.method === "GET" && url === "/health") return send(res, 200, { ok: true });

    if (req.method === "GET" && url === "/api/ranking") {
      const ranking = Object.values(db.progress)
        .map((p) => {
          const s = p.stars || { quiz: 0, lesson: 0, game: 0 };
          return { name: firstName((db.users[p.email] || {}).name || p.email), xp: p.xp || 0, coins: p.coins || 0, stars: (s.quiz || 0) + (s.lesson || 0) + (s.game || 0), level: p.level || null };
        })
        .sort((a, b) => b.xp - a.xp).slice(0, 10);
      return send(res, 200, { ranking });
    }

    if (req.method === "POST" && url === "/api/register") {
      const { name, email, password } = await readBody(req);
      const em = String(email || "").trim().toLowerCase();
      if (!name || String(name).trim().length < 2) return send(res, 400, { error: "Digite seu nome (pelo menos 2 letras)." });
      if (!EMAIL_RE.test(em)) return send(res, 400, { error: "Digite um e-mail válido." });
      if (!passwordValid(password)) return send(res, 400, { error: "A senha precisa de pelo menos 8 caracteres, com maiúscula, minúscula e número." });
      if (db.users[em]) return send(res, 409, { error: "Este e-mail já tem uma conta. Tente entrar." });
      const salt = newSalt();
      const user = { name: String(name).trim(), email: em, salt, hash: hashPassword(password, salt), createdAt: new Date().toISOString() };
      db.users[em] = user;
      db.progress[em] = { ...DEFAULT_PROGRESS, email: em, updatedAt: new Date().toISOString() };
      const token = newToken();
      db.sessions[token] = { email: em, createdAt: Date.now() };
      await saveDb();
      return send(res, 201, { token, user: publicUser(user), progress: cleanProgress(db.progress[em]) });
    }

    if (req.method === "POST" && url === "/api/login") {
      const { email, password } = await readBody(req);
      const em = String(email || "").trim().toLowerCase();
      const user = db.users[em];
      // Resposta genérica para não revelar se o e-mail existe.
      if (!user || typeof password !== "string" ||
          crypto.timingSafeEqual(Buffer.from(hashPassword(password, user.salt), "hex"), Buffer.from(user.hash, "hex")) === false) {
        return send(res, 401, { error: "E-mail ou senha incorretos. Confira e tente de novo." });
      }
      const token = newToken();
      db.sessions[token] = { email: em, createdAt: Date.now() };
      await saveDb();
      return send(res, 200, { token, user: publicUser(user), progress: cleanProgress(db.progress[em]) });
    }

    // Rotas com token:
    const email = authEmail(req);
    if (!email) return send(res, 401, { error: "Faça login para continuar." });

    if (req.method === "POST" && url === "/api/logout") {
      const token = (req.headers.authorization || "").replace(/^Bearer\s+/, "");
      delete db.sessions[token];
      await saveDb();
      return send(res, 200, { ok: true });
    }
    if (req.method === "GET" && url === "/api/me") {
      return send(res, 200, { user: publicUser(db.users[email]), progress: cleanProgress(db.progress[email]) });
    }
    if (req.method === "POST" && url === "/api/progress") {
      const body = await readBody(req);
      const merged = cleanProgress({ ...(db.progress[email] || {}), ...(body.progress || body) });
      merged.email = email;
      merged.updatedAt = new Date().toISOString();
      db.progress[email] = merged;
      await saveDb();
      return send(res, 200, { progress: merged });
    }
    return send(res, 404, { error: "Rota não encontrada." });
  } catch (e) {
    console.error(e);
    return send(res, 400, { error: e.message || "Requisição inválida." });
  }
}

loadDb();
const server = http.createServer((req, res) => {
  if (req.url.startsWith("/api/") || req.url === "/health") return handleApi(req, res);
  if (req.method === "GET") return serveStatic(req, res);
  res.writeHead(405, { "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Método não permitido." }));
});
server.listen(PORT, HOST, () => {
  console.log(`FalaAí rodando em http://${HOST}:${PORT} (banco em ${DATA_FILE})`);
});
