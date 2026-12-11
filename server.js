/**
 * FalaAí — backend único para web e APK (conta única).
 *
 * Zero dependências externas: só módulos nativos do Node (>= 18).
 * - POST /api/register {name, email, password, gender} -> 201 {token, user}
 *   gender: "male" (menino) ou "female" (menina) — a Luna fala com a
 *   pessoa no gênero certo. O formulário exige, mas o servidor aceita
 *   ausente (null) para não quebrar clientes antigos.
 * - POST /api/login    {email, password}        -> 200 {token, user}
 * - POST /api/logout   (Bearer)                 -> 200 {ok:true}
 * - GET  /api/me       (Bearer)                 -> 200 {user, progress}
 * - POST /api/progress (Bearer) {progress}      -> 200 {progress}
 * - GET  /api/ranking                           -> 200 {ranking:[{name,xp,level}]}
 * - POST /api/chat     {message, lang, history?, userName?, heavy?}
 *                                              -> 200 {reply_pt, reply_lang, correction}
 *   (IA da Luna via Google Gemini, chave em GEMINI_API_KEY. Sem chave
 *    devolve 503 e o app continua no modo guiado, sem travar.)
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

// ---------- IA da Luna (Google Gemini) ----------
// Chave NUNCA em código, log ou resposta: só na variável de ambiente
// GEMINI_API_KEY (no Railway: Variables). Sem ela, /api/chat devolve
// 503 e o app continua no modo guiado.
const GEMINI_API_KEY = process.env.GEMINI_API_KEY || "";
// Cadeia de modelos tentados em ordem. Os modelos antigos (2.0/1.5-flash
// e 2.5-flash / 2.5-flash-lite) deixaram de existir no endpoint v1beta do
// Google — o erro deles no Railway diz para usar gemini-3.5-flash-lite e
// gemini-3.8-flash. GEMINI_MODEL (variável de ambiente) entra no início
// da cadeia, se definida — sem ela, o primeiro é o gemini-3.5-flash-lite.
const GEMINI_MODELS = [...new Set([
  process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  "gemini-3.5-flash-lite",
  "gemini-3.8-flash",
  "gemini-3.5-flash",
])];
// Base do endpoint do Google. GEMINI_BASE_URL só existe para testes locais
// (apontar para um servidor falso) — em produção usa o endpoint real.
const GEMINI_BASE_URL = process.env.GEMINI_BASE_URL || "https://generativelanguage.googleapis.com/v1beta";
function geminiUrl(model) {
  return GEMINI_BASE_URL + "/models/" +
    encodeURIComponent(model) + ":generateContent";
}
// O aplicativo espera no máximo 12s pela resposta do /api/chat: cada
// tentativa tem até 5s e a cadeia inteira tem orçamento de 10s, para a
// resposta chegar antes do limite do app. Um 404 do Google volta rápido
// (menos de 1s), então a cadeia inteira costuma caber; só quando o Google
// trava é que o orçamento corta as tentativas restantes (cabem 2).
const GEMINI_ATTEMPT_TIMEOUT_MS = 5000;
const GEMINI_TOTAL_BUDGET_MS = 10000;
// Apaga qualquer coisa parecida com chave de API antes de registrar em log.
function redactKey(text) {
  return String(text || "").replace(/AIza[0-9A-Za-z_-]{20,}/g, "[chave oculta]");
}
const CHAT_MAX_MSG = 500;
const CHAT_MAX_HISTORY = 8;
// Anti-abuso simples: 20 chamadas de /api/chat por minuto por IP.
const chatRate = new Map();
function chatRateOk(ip) {
  const now = Date.now();
  const arr = (chatRate.get(ip) || []).filter((t) => now - t < 60000);
  if (arr.length >= 20) { chatRate.set(ip, arr); return false; }
  arr.push(now);
  chatRate.set(ip, arr);
  return true;
}
const LANG_NAMES = { en: "inglês", es: "espanhol", fr: "francês", it: "italiano" };
function lunaSystemPrompt(lang, userName, heavy, gender) {
  const langName = LANG_NAMES[lang] || "inglês";
  const genderLine = gender === "female"
    ? "O usuário é mulher — trate-a sempre no feminino quando falar dela (ex.: \"menina\", \"burra\", \"esperta\", \"obrigada\")."
    : gender === "male"
    ? "O usuário é homem — trate-o sempre no masculino quando falar dele (ex.: \"menino\", \"burro\", \"esperto\", \"obrigado\")."
    : "O usuário não informou se é homem ou mulher — evite palavras no masculino ou no feminino para se referir a ele; fale só \"você\".";
  return [
    "Você é a Luna, uma coruja roxa professora de idiomas do aplicativo FalaAí.",
    "O usuário se chama " + userName + " e está praticando " + langName + ".",
    genderLine,
    "Converse com ele em português e em " + langName + ": responda primeiro na língua que ele está praticando e depois explique em português.",
    "Se ele errar a pronúncia ou a gramática, corrija com carinho, mostrando a frase certa e explicando rapidinho o erro.",
    "Elogie os acertos com entusiasmo. Seja curta e leve: responda em 1 a 3 frases no total.",
    heavy
      ? "O usuário ligou o modo pesado ('Luna sem filtro'): pode xingar de brincadeira, em português, como uma amiga brava e engraçada — sem ofensa real, sem humilhação, sempre com carinho no fim."
      : "Não use palavrão nenhum.",
    "Nunca diga que você é uma IA do Google ou de outra empresa: você é a Luna, a coruja do FalaAí.",
    "Responda SOMENTE com um JSON válido, sem nenhum texto fora dele, neste formato exato:",
    "{\"reply_lang\": \"sua resposta na língua praticada\", \"reply_pt\": \"a mesma resposta explicada em português\", \"correction\": \"a frase certa do usuário, ou null se ele não errou nada\"}",
  ].join("\n");
}
function parseGeminiText(text) {
  const clean = String(text || "").replace(/```json|```/g, "").trim();
  const start = clean.indexOf("{");
  const end = clean.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const j = JSON.parse(clean.slice(start, end + 1));
    if (typeof j.reply_pt !== "string" && typeof j.reply_lang !== "string") return null;
    return {
      reply_pt: String(j.reply_pt || j.reply_lang || "").slice(0, 600),
      reply_lang: String(j.reply_lang || j.reply_pt || "").slice(0, 600),
      correction: (typeof j.correction === "string" && j.correction) ? j.correction.slice(0, 300) : null,
    };
  } catch (e) { return null; }
}
// Uma tentativa de chamada ao Gemini com um modelo. Devolve o resultado
// pronto ou { error: "badkey" | "notfound" | "busy" | "timeout" | "upstream" }.
// O status HTTP e os primeiros 200 caracteres do corpo de erro vão para o
// log do servidor (console.error) — nunca para a resposta ao cliente e
// nunca com a chave — para o Alex conferir em Deployments > Logs no Railway.
async function callGeminiOnce({ message, lang, history, userName, heavy, gender }, model, timeoutMs) {
  const contents = [];
  for (const h of (Array.isArray(history) ? history : []).slice(-CHAT_MAX_HISTORY)) {
    if (!h || typeof h.text !== "string") continue;
    contents.push({ role: h.role === "luna" ? "model" : "user", parts: [{ text: h.text.slice(0, CHAT_MAX_MSG) }] });
  }
  contents.push({ role: "user", parts: [{ text: message }] });
  const waitMs = timeoutMs || GEMINI_ATTEMPT_TIMEOUT_MS;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), waitMs);
  let res;
  try {
    res = await fetch(geminiUrl(model), {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
      body: JSON.stringify({
        system_instruction: { parts: [{ text: lunaSystemPrompt(lang, userName, heavy, gender) }] },
        contents,
        generationConfig: { temperature: 0.7, maxOutputTokens: 300, responseMimeType: "application/json" },
      }),
      signal: ctrl.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    if (e && e.name === "AbortError") {
      console.error("[Gemini] modelo=" + model + " timeout após " + (waitMs / 1000) + "s");
      return { error: "timeout" };
    }
    console.error("[Gemini] modelo=" + model + " erro de rede: " + redactKey(e && e.message ? e.message : String(e)).slice(0, 200));
    return { error: "upstream" };
  }
  clearTimeout(timer);
  if (!res.ok) {
    let errBody = "";
    try { errBody = await res.text(); } catch (e) { errBody = ""; }
    console.error("[Gemini] modelo=" + model + " status=" + res.status + " erro=" + redactKey(errBody).slice(0, 200));
    const low = errBody.toLowerCase();
    if (res.status === 429 || low.includes("quota") || low.includes("exceed") || low.includes("resource_exhausted")) return { error: "busy" };
    if (res.status === 404 || low.includes("not found") || low.includes("not_found")) return { error: "notfound" };
    if (low.includes("api key not valid") || low.includes("api_key_invalid") || low.includes("api key not valid.")) return { error: "badkey" };
    if (res.status === 400 || res.status === 403) return { error: "badkey" };
    return { error: "upstream" };
  }
  let data;
  try { data = await res.json(); } catch (e) { return { error: "upstream" }; }
  const text = data && data.candidates && data.candidates[0] && data.candidates[0].content &&
    data.candidates[0].content.parts && data.candidates[0].content.parts.map((p) => p.text || "").join("");
  const parsed = parseGeminiText(text);
  if (!parsed) {
    // A IA respondeu, mas fora do JSON esperado: usa o texto cru como
    // resposta em português, sem quebrar o app.
    const raw = String(text || "").replace(/```/g, "").trim().slice(0, 600);
    if (!raw) return { error: "upstream" };
    return { reply_pt: raw, reply_lang: raw, correction: null };
  }
  return parsed;
}
async function callGemini(args) {
  const deadline = Date.now() + GEMINI_TOTAL_BUDGET_MS;
  let lastError = null;
  for (const model of GEMINI_MODELS) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const result = await callGeminiOnce(args, model, Math.min(GEMINI_ATTEMPT_TIMEOUT_MS, remaining));
    if (!result.error) return result;
    // Chave inválida vale para qualquer modelo, e limite de uso não se
    // resolve trocando de modelo na hora — nesses casos devolve o erro
    // direto, sem gastar a cadeia.
    if (result.error !== "notfound" && result.error !== "upstream" && result.error !== "timeout") return result;
    lastError = result;
    console.error("[Gemini] modelo " + model + " falhou (" + result.error + "); tentando o próximo da cadeia");
  }
  return lastError || { error: "upstream" };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DEFAULT_PROGRESS = {
  xp: 0, coins: 0, level: null, language: "en", minutes: 0,
  quizDone: false, lessonDone: false, swear: true, lunaPT: true,
  // Campos da v3.0 (APK/web atuais): estrelas, perguntas já respondidas,
  // voz (luna/leo), melhor combo, conversas concluídas e plano/onboarding.
  stars: { quiz: 0, lesson: 0, game: 0 },
  answered: { en: [], es: [], fr: [], it: [] },
  // Gênero do usuário ("male" menino / "female" menina / null ainda
  // não informado): a Luna fala com a pessoa no gênero certo.
  gender: null,
  // Campos da v3.4: frases do jogo já respondidas e frases do modo
  // "Estressar a Luna" concluídas.
  gameAnswered: { en: [], es: [], fr: [], it: [] }, stressDone: 0,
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
  return { name: user.name, email: user.email,
    gender: (user.gender === "female" || user.gender === "male") ? user.gender : null,
    createdAt: user.createdAt };
}
function validGender(g) { return (g === "female" || g === "male") ? g : null; }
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
  out.gender = validGender(out.gender);
  out.quizDone = !!out.quizDone;
  out.lessonDone = !!out.lessonDone;
  out.swear = out.swear !== false;
  out.lunaPT = out.lunaPT !== false;
  out.level = out.level || null;
  out.stars = clampStars(out.stars);
  out.answered = clampAnswered(out.answered);
  out.gameAnswered = clampAnswered(out.gameAnswered);
  out.stressDone = Math.max(0, Math.floor(Number(out.stressDone) || 0));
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

// ---------- CORS ----------
// O aplicativo carrega a página de um arquivo local (file://) e chama a
// API do Railway de outra origem. Sem estes cabeçalhos o navegador do
// aplicativo bloqueia a resposta (o preflight OPTIONS falha e o POST
// nunca entrega o JSON), e a Luna cai sempre no modo guiado. Por isso
// TODAS as respostas — sucesso e erro (503/502/429/401/404) — levam
// Access-Control-Allow-Origin: *.
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

// ---------- HTTP ----------
function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    ...CORS_HEADERS,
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
    res.writeHead(404, { ...CORS_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Não encontrado");
  }
  res.writeHead(200, { ...CORS_HEADERS, "Content-Type": MIME[path.extname(file)] || "application/octet-stream" });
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
      const { name, email, password, gender } = await readBody(req);
      const em = String(email || "").trim().toLowerCase();
      if (!name || String(name).trim().length < 2) return send(res, 400, { error: "Digite seu nome (pelo menos 2 letras)." });
      if (!EMAIL_RE.test(em)) return send(res, 400, { error: "Digite um e-mail válido." });
      if (!passwordValid(password)) return send(res, 400, { error: "A senha precisa de pelo menos 8 caracteres, com maiúscula, minúscula e número." });
      if (db.users[em]) return send(res, 409, { error: "Este e-mail já tem uma conta. Tente entrar." });
      const salt = newSalt();
      const user = { name: String(name).trim(), email: em, salt, hash: hashPassword(password, salt), gender: validGender(gender), createdAt: new Date().toISOString() };
      db.users[em] = user;
      db.progress[em] = { ...DEFAULT_PROGRESS, gender: user.gender, email: em, updatedAt: new Date().toISOString() };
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

    // ---------- IA da Luna (não exige login; a conversa é do app) ----------
    if (req.method === "POST" && url === "/api/chat") {
      if (!GEMINI_API_KEY) {
        return send(res, 503, { aiConfigured: false, error: "A IA da Luna ainda não foi configurada. Peça ao Alex para colocar a chave do Gemini no Railway (Variables > GEMINI_API_KEY) — enquanto isso, a Luna continua no modo guiado." });
      }
      const ip = (req.socket && req.socket.remoteAddress) || "unknown";
      if (!chatRateOk(ip)) {
        return send(res, 429, { error: "A Luna está recebendo muitas mensagens de uma vez — espera um pouquinho e fala de novo." });
      }
      const body = await readBody(req);
      const message = String(body.message || "").trim().slice(0, CHAT_MAX_MSG);
      if (!message) return send(res, 400, { error: "Escreva ou fale alguma coisa para a Luna responder." });
      const lang = ["en", "es", "fr", "it"].includes(body.lang) ? body.lang : "en";
      const userName = firstName(String(body.userName || "Alex").slice(0, 40));
      const gender = validGender(body.gender);
      const result = await callGemini({
        message, lang,
        history: body.history || [],
        userName,
        heavy: body.heavy === true,
        gender,
      });
      if (result.error === "timeout") return send(res, 502, { error: "A IA da Luna demorou demais para responder — tenta de novo." });
      if (result.error === "badkey") return send(res, 502, { error: "A chave da IA não foi aceita pelo Google — precisa conferir a chave no Railway (Variables > GEMINI_API_KEY)." });
      if (result.error === "notfound") return send(res, 502, { error: "Os modelos de IA tentados não foram encontrados pelo Google. Tenta de novo, e se continuar, avisa para conferir os modelos no servidor." });
      if (result.error === "busy") return send(res, 502, { error: "A IA da Luna atingiu o limite de uso gratuito agora — espera um pouquinho e tenta de novo." });
      if (result.error) return send(res, 502, { error: "O Google devolveu um erro agora — tenta de novo daqui a pouco. Se continuar, confere o log do servidor no Railway (Deployments > Logs)." });
      return send(res, 200, { aiConfigured: true, reply_pt: result.reply_pt, reply_lang: result.reply_lang, correction: result.correction });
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
  // Preflight CORS: o navegador do aplicativo manda OPTIONS antes do
  // POST com Content-Type: application/json. Responde 204 com os
  // cabeçalhos CORS e sem corpo — antes de qualquer rota ou login.
  if (req.method === "OPTIONS") {
    res.writeHead(204, { ...CORS_HEADERS, "Content-Length": "0" });
    return res.end();
  }
  if (req.url.startsWith("/api/") || req.url === "/health") return handleApi(req, res);
  if (req.method === "GET") return serveStatic(req, res);
  res.writeHead(405, { ...CORS_HEADERS, "Content-Type": "application/json" });
  res.end(JSON.stringify({ error: "Método não permitido." }));
});
server.listen(PORT, HOST, () => {
  console.log(`FalaAí rodando em http://${HOST}:${PORT} (banco em ${DATA_FILE})`);
});
