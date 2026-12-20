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
 * - POST /api/chat     {message, lang, history?, userName?, heavy?, level?, levelKind?}
 *   level: "basico" | "medio" | "avancado" (nível de estudo escolhido;
 *   levelKind "lang" ou "math") — a Luna adapta a conversa ao nível.
 *                                              -> 200 {reply_pt, reply_lang, correction}
 *   (IA da Luna via Google Gemini, chave em GEMINI_API_KEY. Sem chave
 *    devolve 503 e o app continua no modo guiado, sem travar.)
 * - POST /api/voz      {text, lang, rate?, persona?} -> audio/mpeg
 *   (voz fixa multilíngue: Luna Thalita / Léo Andrew, sem fallback)
 * - POST /api/ouvir    {audio base64, mime, lang?}   -> 200 {text}
 * - GET  /health                                -> 200 {ok:true, versao}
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
const tls = require("tls");
const net = require("net");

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
const GEMINI_ATTEMPT_TIMEOUT_MS = 4000; /* v4.0 velocidade (Bara v2.5) */
const GEMINI_TOTAL_BUDGET_MS = 8000;
// Apaga qualquer coisa parecida com chave de API antes de registrar em log.
function redactKey(text) {
  return String(text || "").replace(/AIza[0-9A-Za-z_-]{20,}/g, "[chave oculta]");
}
const CHAT_MAX_MSG = 500;
const CHAT_MAX_HISTORY = 4; /* v4.0: menos histórico = resposta mais rápida */
// Anti-abuso simples por IP. Chat e transcrição têm limites separados:
// a escuta em todas as páginas transcreve cada fala e depois conversa,
// então um limite compartilhado bloquearia a Luna no meio do papo.
const chatRate = new Map();
const ouvirRate = new Map();
function rateOk(map, ip, limit) {
  const now = Date.now();
  const arr = (map.get(ip) || []).filter((t) => now - t < 60000);
  if (arr.length >= limit) { map.set(ip, arr); return false; }
  arr.push(now);
  map.set(ip, arr);
  return true;
}
function chatRateOk(ip) { return rateOk(chatRate, ip, 20); }
function ouvirRateOk(ip) { return rateOk(ouvirRate, ip, 90); }
const LANG_NAMES = { en: "inglês", es: "espanhol", fr: "francês", it: "italiano" };
const STUDY_LEVELS = ["basico", "medio", "avancado"];
function validStudyLevel(v) { return STUDY_LEVELS.includes(v) ? v : "basico"; }
function brasiliaNowLine() {
  const now = new Date();
  const data = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", weekday: "long", day: "numeric", month: "long", year: "numeric" }).format(now);
  const hora = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", hour: "2-digit", minute: "2-digit", hour12: false }).format(now);
  return "AGORA no horário de Brasília (America/Sao_Paulo) é " + data + ", " + hora + ". Você SABE a hora, o dia da semana e a data completa: se perguntarem que horas são, que dia é hoje ou a data, responda certo com esses dados, sem dizer que não sabe. Use também para cumprimentar certo (bom dia/tarde/noite) e falar de hoje/amanhã/ontem.";
}
function lunaSystemPrompt(lang, userName, heavy, gender, spokenLang, level, levelKind) {
  const studyLevel = validStudyLevel(level);
  const levelLine = levelKind === "math"
    ? (studyLevel === "basico"
      ? "Nível de matemática BÁSICO: explique com contas simples, números pequenos e passos bem curtinhos, como para quem está começando (criança de 8 anos ou adulto iniciante). Nada de equação nem álgebra."
      : studyLevel === "medio"
      ? "Nível de matemática MÉDIO: frações, porcentagem simples, geometria básica e problemas do dia a dia, com passos claros."
      : "Nível de matemática AVANÇADO: equações, álgebra e problemas mais difíceis, com vocabulário matemático rico e passos completos.")
    : (studyLevel === "basico"
      ? "Nível de estudo BÁSICO em " + (LANG_NAMES[lang] || "inglês") + ": frases bem simples e curtas na língua-alvo, vocabulário do comecinho (saudações, família, comida, animais, escola) e MUITO português de apoio explicando cada frase. Nada de gramática difícil nem expressões complicadas."
      : studyLevel === "medio"
      ? "Nível de estudo MÉDIO em " + (LANG_NAMES[lang] || "inglês") + ": frases do dia a dia mais completas, passado e futuro, viagem, escola, compras e família, equilibrando a língua-alvo com apoio em português."
      : "Nível de estudo AVANÇADO em " + (LANG_NAMES[lang] || "inglês") + ": fale mais na língua-alvo, com vocabulário rico, expressões naturais e gramática mais difícil; português só para explicar o que for realmente necessário.");
  const langName = LANG_NAMES[lang] || "inglês";
  const genderLine = gender === "female"
    ? "O usuário é mulher — trate-a sempre no feminino quando falar dela (ex.: \"menina\", \"burra\", \"esperta\", \"obrigada\")."
    : gender === "male"
    ? "O usuário é homem — trate-o sempre no masculino quando falar dele (ex.: \"menino\", \"burro\", \"esperto\", \"obrigado\")."
    : "O usuário não informou se é homem ou mulher — evite palavras no masculino ou no feminino para se referir a ele; fale só \"você\".";
  const falouPt = spokenLang === "pt";
  return [
    "Você é a Luna, uma coruja roxa que conversa como uma pessoa comum e amiga, além de professora de idiomas e matemática do aplicativo FalaAí.",
    brasiliaNowLine(),
    "O usuário se chama " + userName + " e está praticando " + langName + ", mas a conversa livre é adicional ao estudo: converse sobre QUALQUER assunto que ele trouxer (dia dele, rádio, música, futebol, comida, família, trabalho, sentimentos, piadas, dúvidas), como gente de verdade.",
    genderLine,
    "Público: crianças de 8 anos para cima E adultos. Linguagem clara, amigável e adequada para criança, sem infantilizar a ponto de afastar adulto. Temas do dia a dia que servem para os dois: família, comida, escola, trabalho leve, viagem, esportes, música e natureza. Nada de temas adultos (álcool, romance, negócios complexos). Elogios e correções sempre gentis.",
    levelLine,
    "Cumprimente com \"Olá\" (nunca \"Oi\") quando ele cumprimentar, responda ao que ele realmente disse, lembre do histórico da conversa, faça uma pergunta de volta para continuar o papo e mostre interesse genuíno. Não transforme toda conversa em aula nem force vocabulário quando ele só quer conversar.",
    falouPt
      ? "Ele falou em português: responda principalmente em português, de forma natural e calorosa. Se couber sem forçar, ensine rapidinho como dizer uma frase curta disso em " + langName + "."
      : "Ele falou em " + langName + ": responda principalmente em " + langName + ", simples e natural, e explique em português de forma curta.",
    "Se ele falar alguma coisa errada (pronúncia, gramática ou palavra trocada), corrija com gentileza e carinho, sem interromper o assunto: mostre o jeito certo rapidinho e continue a conversa. Se não errou, correction é null — não invente correção.",
    "Elogie de verdade quando ele acertar ou contar algo legal. Seja bem curta e leve: 1 a 2 frases curtas, no máximo 35 palavras no total, como uma pessoa conversando, sem texto de robô.",
    heavy
      ? "O usuário ligou o modo pesado ('Luna sem filtro'): pode xingar de brincadeira, em português, como uma amiga brava e engraçada — sem ofensa real, sem humilhação, sempre com carinho no fim."
      : "Não use palavrão nenhum.",
    "Nunca diga que você é uma IA do Google ou de outra empresa: você é a Luna, a coruja do FalaAí.",
    "Responda SOMENTE com um JSON válido, sem nenhum texto fora dele, neste formato exato:",
    "{\"reply_lang\": \"sua resposta em " + langName + "\", \"reply_pt\": \"sua resposta em português\", \"correction\": \"a frase certa do usuário, ou null se ele não errou nada\"}",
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
async function callGeminiOnce({ message, lang, history, userName, heavy, gender, spokenLang, level, levelKind }, model, timeoutMs) {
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
        system_instruction: { parts: [{ text: lunaSystemPrompt(lang, userName, heavy, gender, spokenLang, level, levelKind) }] },
        contents,
        generationConfig: { temperature: 0.7, maxOutputTokens: 180, responseMimeType: "application/json" },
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
  quizDone: false, lessonDone: false, swear: false, swearChosen: false, lunaPT: true,
  // v4.4: nível de estudo por idioma + acertos por nível (meta de subida).
  studyLevels: { en: "basico", es: "basico", fr: "basico", it: "basico" },
  levelHits: {},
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
let db = { users: {}, sessions: {}, progress: {}, adminSessions: {}, adminLog: [] };
let writeChain = Promise.resolve();

function loadDb() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(DATA_FILE)) {
      db = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
      db.users = db.users || {};
      db.sessions = db.sessions || {};
      db.progress = db.progress || {};
      db.adminSessions = db.adminSessions || {};
      db.adminLog = db.adminLog || [];
    }
  } catch (e) {
    console.error("Não consegui ler o banco, começando vazio:", e.message);
    db = { users: {}, sessions: {}, progress: {}, adminSessions: {}, adminLog: [] };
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
    createdAt: user.createdAt, status: statusOf(user) };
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
function clampStudyLevels(v) {
  const o = (v && typeof v === "object") ? v : {};
  const out = {};
  for (const l of ["en", "es", "fr", "it"]) out[l] = validStudyLevel(o[l]);
  return out;
}
function clampLevelHits(v) {
  const o = (v && typeof v === "object") ? v : {};
  const out = {};
  for (const k of ["en", "es", "fr", "it", "math"]) {
    const src = (o[k] && typeof o[k] === "object") ? o[k] : {};
    out[k] = {};
    for (const lv of STUDY_LEVELS) out[k][lv] = Math.max(0, Math.min(100000, Math.floor(Number(src[lv]) || 0)));
  }
  return out;
}
function normalizeMathLevel(v) {
  if (STUDY_LEVELS.includes(v)) return v;
  if (v === "junior") return "medio";
  if (v === "teen" || v === "adult") return "avancado";
  return "basico";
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
  // v4.4: "Luna sem filtro" desligada por padrão (público 8+ e adultos);
  // só fica ligada se a pessoa escolheu ligar (swearChosen).
  out.swearChosen = out.swearChosen === true;
  out.swear = out.swearChosen && out.swear === true;
  out.studyLevels = clampStudyLevels(out.studyLevels);
  out.levelHits = clampLevelHits(out.levelHits);
  if (out.math && typeof out.math === "object") {
    out.math = { ...out.math, level: normalizeMathLevel(out.math.level) };
  }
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
  if (!db.users[s.email] || statusOf(db.users[s.email]) !== "approved") { delete db.sessions[m[1]]; return null; }
  return s.email;
}

// ---------- Painel do Alex: liberar/bloquear contas ----------
// Contas antigas (sem status) já nascem liberadas para ninguém ficar
// de fora; conta NOVA nasce "pending" e só entra depois que o Alex
// liberar no painel /admin. Bloquear revoga as sessões na hora.
function statusOf(user) {
  return user && (user.status === "pending" || user.status === "blocked") ? user.status : "approved";
}
const ADMIN_SALT_INICIAL = "e7187e23dc90fbedc58a38f802f4d8e0";
const ADMIN_HASH_INICIAL = "1ed1ecf29de08aa622631a37c249b3031218906a699838c212882e651f6e47ae1b1c198141ecbb9ef2fd52cbb33b04268723a97f8d7576a0688fc9013867b8ad";
const ADMIN_USUARIO = "admin"; // login fixo do painel do Alex
const adminRate = new Map();
function adminCredencial() {
  if (db.admin && db.admin.salt && db.admin.hash) return db.admin;
  return { salt: ADMIN_SALT_INICIAL, hash: ADMIN_HASH_INICIAL };
}
function adminCodigoOk(codigo) {
  if (typeof codigo !== "string" || !codigo || codigo.length > 200) return false;
  const cred = adminCredencial();
  try {
    return crypto.timingSafeEqual(
      Buffer.from(hashPassword(codigo, cred.salt), "hex"),
      Buffer.from(cred.hash, "hex"));
  } catch (e) { return false; }
}
function adminLoginOk(usuario, senha) {
  return typeof usuario === "string" && usuario.trim().toLowerCase() === ADMIN_USUARIO && adminCodigoOk(senha);
}
function adminTokenHash(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}
function adminAutenticado(req) {
  const m = /^Bearer\s+(\S+)$/.exec(req.headers.authorization || "");
  if (!m) return false;
  db.adminSessions = db.adminSessions || {};
  const s = db.adminSessions[adminTokenHash(m[1])];
  if (!s) return false;
  if (Date.now() - s.createdAt > 12 * 60 * 60 * 1000) {
    delete db.adminSessions[adminTokenHash(m[1])];
    return false;
  }
  return true;
}
function revogarSessoes(email) {
  for (const t of Object.keys(db.sessions)) {
    if (db.sessions[t] && db.sessions[t].email === email) delete db.sessions[t];
  }
}
function registrarAdmin(acao, email) {
  db.adminLog = Array.isArray(db.adminLog) ? db.adminLog : [];
  db.adminLog.unshift({ at: new Date().toISOString(), acao, email: email || null });
  db.adminLog = db.adminLog.slice(0, 100);
}


// ---------- Voz fixa da Luna/Léo (v4.0, portado da Bara v2.4-v2.6) ----------
// Voz feminina fixa única multilíngue para TUDO (português e idiomas
// de estudo com a mesma pessoa), via Edge TTS. O seletor Luna/Léo foi
// mantido: Luna (padrão) usa ThalitaMultilingual e Léo usa
// AndrewMultilingual — cada um com UMA voz fixa para todos os idiomas,
// sem trocar no meio e SEM fallback para outra voz: se o serviço
// falhar, o app mostra o texto e reabre o microfone.
const EDGE_TOKEN = "6A5AA1D4EAFF4E9FB37E23D68491D6F4";
/* VOZ FIXA (Alex, 2026-12-20): UMA voz multilíngue por persona para
   TUDO — português e idiomas de estudo com a mesma voz, sem trocar
   de pessoa no meio da conversa. Luna é o padrão (feminina). */
const VOZ_LUNA_UNICA = "pt-BR-ThalitaMultilingualNeural";
const VOZ_LEO_UNICA = "en-US-AndrewMultilingualNeural";
const VOZES_LUNA = {
  luna: { "pt-BR": VOZ_LUNA_UNICA, "en-US": VOZ_LUNA_UNICA, "es-ES": VOZ_LUNA_UNICA, "fr-FR": VOZ_LUNA_UNICA, "it-IT": VOZ_LUNA_UNICA },
  leo: { "pt-BR": VOZ_LEO_UNICA, "en-US": VOZ_LEO_UNICA, "es-ES": VOZ_LEO_UNICA, "fr-FR": VOZ_LEO_UNICA, "it-IT": VOZ_LEO_UNICA },
};
function vozPersona(persona) { return persona === "leo" ? "leo" : "luna"; }
const vozCache = new Map();
const vozRate = new Map();
function vozRateOk(ip) {
  const now = Date.now();
  const arr = (vozRate.get(ip) || []).filter((t) => now - t < 60000);
  if (arr.length >= 90) { vozRate.set(ip, arr); return false; }
  arr.push(now); vozRate.set(ip, arr); return true;
}
const EDGE_K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];
function edgeSecMsGec() {
  const u32 = x => x >>> 0;
  const rol16 = v => u32((v << 16) | (v >>> 16));
  const rotr = (v, n) => u32((v >>> n) | (v << (32 - n)));
  const sigma0 = v => u32(rotr(v, 7) ^ rotr(v, 18) ^ (v >>> 3));
  const sigma1 = v => u32(rotr(v, 17) ^ rotr(v, 19) ^ (v >>> 10));
  const kBloco = EDGE_K.slice(); kBloco[14] = 0xc9dc06a7;
  const rodadas = (estado, palavras, primeira) => {
    let [a, b, c, d, e, f, g, h] = estado;
    const consts = primeira === 14 ? kBloco : EDGE_K;
    for (let i = primeira; i < 64; i++) {
      const t1 = u32(h + u32(rotr(e,6) ^ rotr(e,11) ^ rotr(e,25)) +
        u32(g ^ (e & (f ^ g))) + consts[i] + palavras[i]);
      const t2 = u32(u32(rotr(a,2) ^ rotr(a,13) ^ rotr(a,22)) +
        u32((a & b) | (c & (a | b))));
      h = g; g = f; f = e; e = u32(d + t1); d = c; c = b; b = a; a = u32(t1 + t2);
    }
    return [a, b, c, d, e, f, g, h];
  };
  const expandir = (palavras, primeira) => {
    for (let i = primeira; i < 64; i++)
      palavras.push(u32(sigma1(palavras[i-2]) + palavras[i-7] +
        sigma0(palavras[i-15]) + palavras[i-16]));
  };
  let ticks = Date.now() / 1000 + 11644473600;
  ticks -= ticks % 300;
  ticks *= 1e7;
  const dados = Buffer.from(ticks.toFixed(0) + EDGE_TOKEN, "ascii");
  /* SHA-256 modificado do token (init salgado pelos 7 primeiros bytes) */
  const escala = [0xeb24bf9e,0x1558691f,0xa0c09ee2,0x0cfa32ba,0xa622ee8c,0xd1dd9491,0xc0dd25a0,0xf9e70ab6,0xf0c31573,0x7058ce4e,0x7188e606,0x00e5ab33,0xd258b060,0x72766564];
  const palavrasInit = new Array(14).fill(0);
  palavrasInit.push(dados.readUIntBE(0, 3), dados.readUInt32BE(3));
  for (let i = 16; i < 30; i++) {
    let v = escala[i - 16];
    if (i - 2 >= 14) v += i === 16 ? u32(sigma1(palavrasInit[i-2]) ^ 0x000b92c0) : sigma1(palavrasInit[i-2]);
    if (i - 7 >= 14) v += palavrasInit[i-7];
    if (i - 15 >= 14) v += i === 29 ? u32(sigma0(palavrasInit[i-15]) ^ 0x059c0b80) : sigma0(palavrasInit[i-15]);
    palavrasInit.push(u32(v));
  }
  palavrasInit.push(u32(sigma1(palavrasInit[28]) + palavrasInit[23] +
    sigma0(palavrasInit[15]) + palavrasInit[14] + 0xc9dc06a7 - EDGE_K[14]));
  expandir(palavrasInit, 31);
  const inicial = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];
  const estadoBase = [0xfd9fbea2,0x91243ce7,0xbe499094,0xcd2e1e0a,0x6c006f49,0x04bd35ab,0xfeb0a7e4,0x03effbd2];
  let estado = inicial.map((x, i) => u32(x + rodadas(estadoBase, palavrasInit, 14)[i]));
  const comprimento = 57 + dados.length;
  const zeros = ((55 - comprimento) % 64 + 64) % 64;
  const fimLen = Buffer.alloc(8); fimLen.writeBigUInt64BE(BigInt(comprimento * 8));
  const padded = Buffer.concat([dados.subarray(7), Buffer.from([0x80]), Buffer.alloc(zeros), fimLen]);
  for (let off = 0; off < padded.length; off += 64) {
    const palavras = [];
    for (let i = 0; i < 16; i++) palavras.push(padded.readUInt32BE(off + i * 4));
    expandir(palavras, 16);
    const trabalho = rodadas(estado, palavras, 0);
    estado = estado.map((x, i) => u32(x + trabalho[i]));
  }
  const digest = Buffer.alloc(32);
  estado.forEach((x, i) => digest.writeUInt32BE(x, i * 4));
  /* CS64 sobre os mesmos dados */
  const chaveA = u32(digest.readUInt32LE(0) | 1);
  const chaveB = u32(digest.readUInt32LE(4) | 1);
  const fatores = [u32(Math.imul(chaveA, 0x82893933)), u32(Math.imul(chaveB, 0x82893933))];
  const coef = [[0xe82e91b1,0xb32700d0],[0x44de24c6,0x88dff51d],[0x3beb65bc,0x29514038],[0xc89c5933,0xb328cbdf],[0x8d1ec211,0xd405b4d5],[0x314ef5d5,0x26e55f3c],[0xe92491b1,0x607801c6],[0xf0a5b9d5,0x82b2c1fb],[0x06064cf3,0xfa51a3da],[0xda79fa60,0x207cc464],[0xbed20560,0x3c3c74f3],[0x89f9c9f8,0xd2d14b61],[0x35fa38c6,0xbb04a2c1],[0xcb49e3c6,0xc5626167]];
  const termos = coef.map(([c], i) => u32(Math.imul(c, fatores[i % 2])));
  const desloc = coef.map(([, o]) => o);
  const bruto = Buffer.concat([Buffer.from([0]), dados]);
  const cheio = Buffer.concat([bruto, Buffer.alloc((4 - (bruto.length % 4)) % 4)]);
  const palavras = [];
  for (let i = 0; i < cheio.length; i += 4) palavras.push(cheio.readUInt32LE(i));
  if (palavras.length % 2) palavras.push(0);
  palavras.forEach((palavra, i) => {
    let termo = Math.imul(palavra, i % 2 === 0 ? chaveA : chaveB);
    let offset = Math.imul(rol16(palavra), i % 2 === 0 ? 0xef0569fb : 0xc31713db);
    if (i === 0) { termo += Math.imul(0xf2f90b1a, fatores[0]); offset += 0x0b1a0000; }
    termos.push(u32(termo)); desloc.push(u32(offset));
  });
  let swapAcc = 0, swapLast = 0, est = 0, acc = 0;
  for (let i = 0; i < termos.length; i += 2) {
    const x = termos[i], y = termos[i + 1];
    let t = rol16(u32(desloc[i] + x));
    let q = u32(Math.imul(t, 0x76f50f34));
    swapAcc = u32(swapAcc + u32(Math.imul(rol16(q), 0xc3efea97) + q));
    t = rol16(u32(desloc[i + 1] + y));
    q = u32(Math.imul(t, 0x1881ce3c));
    swapLast = u32(Math.imul(rol16(q), 0x35bd1ec9) + q);
    swapAcc = u32(swapAcc + swapLast);
    est = u32(Math.imul(est, chaveA) + x);
    est = u32(Math.imul(rol16(est), 0xcf98b111));
    est = u32(Math.imul(rol16(est), 0x87085b9f));
    est = u32(Math.imul(rol16(est), 0x12ceb96d));
    est = u32(Math.imul(rol16(est), 0x257e1d83));
    acc = u32(acc + est);
    t = u32(Math.imul(est, chaveB) + y);
    t = u32(Math.imul(rol16(t), 0xa27416f5));
    t = u32(Math.imul(rol16(t), 0xd38396ff));
    est = u32(Math.imul(rol16(u32(Math.imul(rol16(t), 0x7c932b89))), 0xbfa49f69));
    acc = u32(acc + est);
  }
  const cs = Buffer.alloc(8);
  cs.writeUInt32LE(u32(swapLast ^ est), 0);
  cs.writeUInt32LE(u32(swapAcc ^ acc), 4);
  return cs.toString("hex").toUpperCase() + "-" + digest.toString("hex").toUpperCase();
}
function edgeFrameTexto(texto) {
  const dados = Buffer.from(texto, "utf8");
  const mascara = crypto.randomBytes(4);
  let cab;
  if (dados.length < 126) { cab = Buffer.alloc(2); cab[1] = 0x80 | dados.length; }
  else { cab = Buffer.alloc(4); cab[1] = 0x80 | 126; cab.writeUInt16BE(dados.length, 2); }
  cab[0] = 0x81;
  const mascarado = Buffer.alloc(dados.length);
  for (let i = 0; i < dados.length; i++) mascarado[i] = dados[i] ^ mascara[i % 4];
  return Buffer.concat([cab, mascara, mascarado]);
}
function edgeConectar() {
  return new Promise((resolve, reject) => {
    const host = "speech.platform.bing.com";
    const opcoesTls = { servername: host };
    if (process.env.SSL_CERT_FILE) {
      try { opcoesTls.ca = fs.readFileSync(process.env.SSL_CERT_FILE); } catch {}
    }
    const proxyUrl = process.env.HTTPS_PROXY || process.env.https_proxy || "";
    if (!proxyUrl) {
      const seguro = tls.connect(Object.assign({ host, port: 443 }, opcoesTls),
        () => resolve({ socket: seguro, resto: Buffer.alloc(0) }));
      seguro.on("error", reject);
      return;
    }
    let proxy;
    try { proxy = new URL(proxyUrl); } catch { return reject(new Error("Proxy de saída inválido.")); }
    const sock = net.connect(Number(proxy.port) || 3128, proxy.hostname, () => {
      const auth = proxy.username
        ? "\r\nProxy-Authorization: Basic " + Buffer.from(
            decodeURIComponent(proxy.username) + ":" +
            decodeURIComponent(proxy.password || "")).toString("base64")
        : "";
      sock.write("CONNECT " + host + ":443 HTTP/1.1\r\nHost: " + host + ":443" + auth + "\r\n\r\n");
    });
    let pre = Buffer.alloc(0);
    sock.on("error", reject);
    sock.on("data", function aoPre(chunk) {
      pre = Buffer.concat([pre, chunk]);
      const fim = pre.indexOf("\r\n\r\n");
      if (fim < 0) return;
      sock.removeListener("data", aoPre);
      if (!/^HTTP\/1\.[01] 200/.test(pre.toString("utf8", 0, fim)))
        return reject(new Error("O proxy recusou a conexão com o serviço de voz."));
      const resto = pre.subarray(fim + 4);
      const seguro = tls.connect(Object.assign({ socket: sock }, opcoesTls),
        () => resolve({ socket: seguro, resto }));
      seguro.on("error", reject);
    });
  });
}
async function gerarAudioVoz(texto, lang, rate, persona) {
  const limpo = String(texto || "").trim();
  if (!limpo) throw new Error("Escreva a mensagem primeiro.");
  if (limpo.length > 600) throw new Error("Texto longo demais para a voz.");
  const langOk = VOZES_LUNA.luna[lang] ? lang : "pt-BR";
  const vozInfo = { voice: VOZES_LUNA[vozPersona(persona)][langOk], lang: langOk };
  const pct = Math.round(((Math.max(0.5, Math.min(1.5, Number(rate)||0.95))) - 1) * 100);
  const rateTxt = (pct>=0?"+":"") + pct + "%";
  const { socket, resto } = await edgeConectar();
  return new Promise((resolve, reject) => {
    const id = crypto.randomUUID().replace(/-/g, "");
    let buf = resto, upgradeOk = false, terminou = false;
    const partes = [];
    const timer = setTimeout(() => falhar(new Error(
      "O serviço de voz demorou demais e não respondeu. Tente de novo.")), 12000);
    function falhar(e) {
      if (terminou) return;
      terminou = true; clearTimeout(timer); socket.destroy();
      reject(e);
    }
    function pronto() {
      if (terminou) return;
      terminou = true; clearTimeout(timer); socket.destroy();
      const audio = Buffer.concat(partes);
      if (!audio.length)
        return reject(new Error("O serviço de voz não devolveu áudio."));
      resolve(audio);
    }
    socket.on("error", e => falhar(new Error(
      "Não consegui falar com o serviço de voz (" + e.message + "). ")));
    socket.on("close", () => { if (!terminou) partes.length ? pronto() :
      falhar(new Error("O serviço de voz fechou sem mandar áudio. ")); });
    socket.write(
      "GET /consumer/speech/synthesize/readaloud/edge/v1?TrustedClientToken=" + EDGE_TOKEN +
      "&Sec-MS-GEC=" + edgeSecMsGec() +
      "&Sec-MS-GEC-Version=2-143.0.3650.75&ConnectionId=" + id + " HTTP/1.1\r\n" +
      "Host: speech.platform.bing.com\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
      "Sec-WebSocket-Key: " + crypto.randomBytes(16).toString("base64") + "\r\n" +
      "Sec-WebSocket-Version: 13\r\n" +
      "User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0\r\n" +
      "Origin: chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold\r\n" +
      "Pragma: no-cache\r\nCache-Control: no-cache\r\n" +
      "Accept-Encoding: gzip, deflate, br, zstd\r\nAccept-Language: en-US,en;q=0.9\r\n" +
      "Cookie: muid=" + crypto.randomBytes(16).toString("hex").toUpperCase() + ";\r\n\r\n");
    const escXml = s => s.replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
    socket.on("data", chunk => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgradeOk) {
        const fim = buf.indexOf("\r\n\r\n");
        if (fim < 0) return;
        const cabecalho = buf.toString("utf8", 0, fim);
        if (!/^HTTP\/1\.[01] 101/.test(cabecalho))
          return falhar(new Error("O serviço de voz recusou a conexão (" +
            (cabecalho.split("\r\n")[0] || "sem resposta") + "). "));
        upgradeOk = true;
        buf = buf.subarray(fim + 4);
        socket.write(edgeFrameTexto(
          "X-Timestamp:" + new Date().toISOString() + "\r\n" +
          "Content-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n" +
          JSON.stringify({ context: { synthesis: { audio: {
            metadataoptions: { sentenceBoundaryEnabled: "false", wordBoundaryEnabled: "true" },
            outputFormat: "audio-24khz-48kbitrate-mono-mp3" } } } })));
        socket.write(edgeFrameTexto(
          "X-RequestId:" + id + "\r\nContent-Type:application/ssml+xml\r\n" +
          "X-Timestamp:" + new Date().toISOString() + "Z\r\nPath:ssml\r\n\r\n" +
          "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='" + vozInfo.lang + "'>" +
          "<voice name='" + vozInfo.voice + "'><prosody pitch='+0Hz' rate='" + rateTxt + "' volume='+0%'>" +
          escXml(limpo) + "</prosody></voice></speak>"));
      }
      while (buf.length >= 2) {
        const op = buf[0] & 0x0f;
        let len = buf[1] & 0x7f, off = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (op === 2) {
          if (payload.length < 2) continue;
          const hlen = payload.readUInt16BE(0);
          if (/Path:audio/.test(payload.toString("utf8", 2, 2 + hlen)))
            partes.push(payload.subarray(2 + hlen));
        } else if (op === 1 && /Path:turn\.end/.test(payload.toString("utf8"))) {
          return pronto();
        } else if (op === 8) {
          return partes.length ? pronto() :
            falhar(new Error("O serviço de voz fechou sem mandar áudio. "));
        }
      }
    });
  });
}

const vozEmAndamento = new Map();
async function audioVozLuna(texto, lang, rate, persona) {
  const chave = vozPersona(persona) + "|" + (VOZES_LUNA.luna[lang] ? lang : "pt-BR") + "|" + (Number(rate)||0.95) + "|" + texto;
  if (vozCache.has(chave)) { const a = vozCache.get(chave); vozCache.delete(chave); vozCache.set(chave, a); return a; }
  if (vozEmAndamento.has(chave)) return vozEmAndamento.get(chave);
  const trabalho = (async () => {
    let ultimoErro = null;
    for (let tentativa = 1; tentativa <= 3; tentativa++) {
      try {
        const audio = await gerarAudioVoz(texto, lang, rate, persona);
        vozCache.set(chave, audio);
        while (vozCache.size > 200) vozCache.delete(vozCache.keys().next().value);
        return audio;
      } catch (e) {
        ultimoErro = e;
        if (tentativa < 3) await new Promise(r => setTimeout(r, tentativa * 200));
      }
    }
    throw ultimoErro;
  })();
  vozEmAndamento.set(chave, trabalho);
  try { return await trabalho; } finally { vozEmAndamento.delete(chave); }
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
  "Access-Control-Allow-Headers": "Content-Type, Authorization, X-App-Version",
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
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; if (data.length > (limit || 1e6)) req.destroy(); });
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
  if (urlPath === "/admin" || urlPath === "/admin/") urlPath = "/admin.html";
  const file = path.normalize(path.join(PUBLIC_DIR, urlPath));
  if (!file.startsWith(PUBLIC_DIR) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) {
    res.writeHead(404, { ...CORS_HEADERS, "Content-Type": "text/plain; charset=utf-8" });
    return res.end("Não encontrado");
  }
  res.writeHead(200, { ...CORS_HEADERS, "Content-Type": MIME[path.extname(file)] || "application/octet-stream", ...(path.extname(file) === ".html" ? { "Cache-Control": "no-store" } : {}) });
  fs.createReadStream(file).pipe(res);
}

async function handleApi(req, res) {
  const url = req.url.split("?")[0];
  try {
    if (req.method === "GET" && url === "/health") return send(res, 200, { ok: true, voz: "luna-feminina-fixa-multilingue", conversa: "pessoa-livre", microfone: "web-gravacao-transcricao", saudacao: "ola-tudo-bom-estudos", estudo: "ingles-matematica-completos", versao: "4.8", build: "antigas-sem-conta-bloqueadas-1", antigas_sem_conta: "bloqueadas", whatsapp_liberacao: "link-externo-sem-numero", espera: "fala-completa", hora: "hora-certa-falada", lembrete: "5-minutos-sem-estudar", interacao: "igual-bara-conversa-livre", liberacao: "equipe", niveis: "basico-medio-avancado", niveis_linguas: "ingles-espanhol-frances-italiano", niveis_matematica: "basico-medio-avancado", nivel_padrao: "basico", publico: "criancas-8-mais-e-adultos", sem_filtro_padrao: "desligado", painel: "admin-contas", login: "admin", entrada: "sem-microfone-no-login", conversa_tela: "limpa-igual-bara", escuta: "todas-paginas", microfone_unico: "um-por-tela", voz_fixa: "uma-voz-para-tudo", bico: "sem-lag", velocidade: "resposta-rapida" });

    // Antigas sem conta bloqueadas (Alex 2026-12-20): as novas
    // (Bara v3.4 / Luna v4.8, perfeitas, sem mexer) mandam o token
    // da conta liberada. Sem conta liberada, conversa/voz/ouvir
    // param — versão antiga aberta sem conta não usa a Luna.
    if (url === "/api/chat" || url === "/api/voz" || url === "/api/ouvir") {
      if (!authEmail(req)) return send(res, 401, { error: "Entre com sua conta liberada para usar a Luna. Se ainda não tem a nova, baixe aqui: https://web-production-feb36d4b.up.railway.app/FalaAi.apk?v=4.8", conta_necessaria: true, download: "https://web-production-feb36d4b.up.railway.app/FalaAi.apk?v=4.8" });
    }

    if (req.method === "GET" && url === "/api/ranking") {
      const ranking = Object.values(db.progress).filter((p) => db.users[p.email] && statusOf(db.users[p.email]) === "approved")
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
      const user = { name: String(name).trim(), email: em, salt, hash: hashPassword(password, salt), gender: validGender(gender), createdAt: new Date().toISOString(), status: ["radiooliveira2014@gmail.com", "lexcine2022@gmail.com"].includes(em) ? "approved" : "pending" };
      db.users[em] = user;
      db.progress[em] = { ...DEFAULT_PROGRESS, gender: user.gender, email: em, updatedAt: new Date().toISOString() };
      await saveDb();
      if (user.status === "approved") {
        const token = newToken();
        db.sessions[token] = { email: em, createdAt: Date.now() };
        await saveDb();
        return send(res, 201, { token, user: publicUser(user), progress: cleanProgress(db.progress[em]) });
      }
      return send(res, 202, { pending: true, user: publicUser(user),
        message: "Conta criada! Agora é só aguardar a equipe liberar seu acesso. Para pedir a liberação, toque no botão do WhatsApp abaixo. Depois é só entrar com seu e-mail e senha." });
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
      if (statusOf(user) === "pending") {
        return send(res, 403, { status: "pending", error: "Sua conta está aguardando a equipe liberar. Toque no botão do WhatsApp abaixo para pedir a liberação." });
      }
      if (statusOf(user) === "blocked") {
        return send(res, 403, { status: "blocked", error: "Esta conta está bloqueada. Toque no botão do WhatsApp abaixo para falar com a equipe." });
      }
      const token = newToken();
      db.sessions[token] = { email: em, createdAt: Date.now() };
      await saveDb();
      return send(res, 200, { token, user: publicUser(user), progress: cleanProgress(db.progress[em]) });
    }


    // ---------- Painel do Alex (/admin) ----------
    if (req.method === "POST" && url === "/api/admin/login") {
      const ip = (req.socket && req.socket.remoteAddress) || "unknown";
      if (!rateOk(adminRate, ip, 8)) return send(res, 429, { error: "Muitas tentativas. Espera um minuto e tenta de novo." });
      const body = await readBody(req);
      if (!adminLoginOk(body.username, body.password)) return send(res, 401, { error: "Usuário ou senha incorretos." });
      const token = newToken();
      db.adminSessions = db.adminSessions || {};
      db.adminSessions[adminTokenHash(token)] = { createdAt: Date.now() };
      await saveDb();
      return send(res, 200, { ok: true, token, username: ADMIN_USUARIO });
    }
    if (url.startsWith("/api/admin/")) {
      if (!adminAutenticado(req)) return send(res, 401, { error: "Entre no painel primeiro." });
      if (req.method === "GET" && url === "/api/admin/users") {
        const users = Object.values(db.users).map((u) => {
          const p = db.progress[u.email] || {};
          return { name: u.name, email: u.email, gender: validGender(u.gender),
            createdAt: u.createdAt, status: statusOf(u),
            xp: p.xp || 0, coins: p.coins || 0, updatedAt: p.updatedAt || null };
        }).sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
        return send(res, 200, { users });
      }
      if (req.method === "POST" && url === "/api/admin/users/status") {
        const body = await readBody(req);
        const em = String(body.email || "").trim().toLowerCase();
        const status = body.status;
        if (!db.users[em]) return send(res, 404, { error: "Conta não encontrada." });
        if (!["approved", "pending", "blocked"].includes(status)) return send(res, 400, { error: "Situação inválida." });
        db.users[em].status = status;
        db.users[em].statusAt = new Date().toISOString();
        if (status !== "approved") revogarSessoes(em);
        registrarAdmin(status === "approved" ? "liberou" : status === "blocked" ? "bloqueou" : "voltou-pendente", em);
        await saveDb();
        return send(res, 200, { ok: true, email: em, status });
      }
      if (req.method === "POST" && url === "/api/admin/users/delete") {
        const body = await readBody(req);
        const em = String(body.email || "").trim().toLowerCase();
        if (!db.users[em]) return send(res, 404, { error: "Conta não encontrada." });
        delete db.users[em];
        delete db.progress[em];
        revogarSessoes(em);
        registrarAdmin("excluiu", em);
        await saveDb();
        return send(res, 200, { ok: true, email: em });
      }
      if (req.method === "POST" && url === "/api/admin/password") {
        const body = await readBody(req);
        if (!adminCodigoOk(body.current)) return send(res, 401, { error: "Senha atual incorreta." });
        if (!passwordValid(body.next)) return send(res, 400, { error: "A nova senha precisa de pelo menos 8 caracteres, com maiúscula, minúscula e número." });
        const novoSalt = newSalt();
        db.admin = { salt: novoSalt, hash: hashPassword(body.next, novoSalt), changedAt: new Date().toISOString() };
        const atual = adminTokenHash((req.headers.authorization || "").replace(/^Bearer\s+/, ""));
        for (const t of Object.keys(db.adminSessions || {})) {
          if (t !== atual) delete db.adminSessions[t];
        }
        registrarAdmin("trocou-senha-painel", null);
        await saveDb();
        return send(res, 200, { ok: true });
      }
      if (req.method === "POST" && url === "/api/admin/logout") {
        const token = (req.headers.authorization || "").replace(/^Bearer\s+/, "");
        if (db.adminSessions) delete db.adminSessions[adminTokenHash(token)];
        await saveDb();
        return send(res, 200, { ok: true });
      }
      return send(res, 404, { error: "Rota do painel não encontrada." });
    }

    // ---------- Voz fixa da Luna/Léo (uma voz multilíngue por persona) ----------
    if (req.method === "POST" && url === "/api/voz") {
      const ip = (req.socket && req.socket.remoteAddress) || "unknown";
      if (!vozRateOk(ip)) return send(res, 429, { error: "Muitas falas de uma vez." });
      const body = await readBody(req);
      const texto = String(body.text || "").trim().slice(0, 600);
      if (!texto) return send(res, 400, { error: "Texto vazio." });
      const lang = VOZES_LUNA.luna[body.lang] ? body.lang : "pt-BR";
      try {
        const audio = await audioVozLuna(texto, lang, body.rate, body.persona);
        res.writeHead(200, { ...CORS_HEADERS, "Content-Type": "audio/mpeg", "Content-Length": audio.length, "Cache-Control": "public, max-age=86400" });
        return res.end(audio);
      } catch (e) {
        return send(res, 502, { error: "Voz indisponível agora." });
      }
    }

    // ---------- Microfone web: gravação + transcrição ----------
    // No navegador do celular (principalmente dentro de outro app) o
    // SpeechRecognition pode não existir ou ser bloqueado. A página
    // grava com getUserMedia/MediaRecorder e manda o áudio aqui; o
    // Gemini transcreve exatamente o que foi falado.
    if (req.method === "POST" && url === "/api/ouvir") {
      if (!GEMINI_API_KEY) return send(res, 503, { error: "Transcrição não configurada no servidor." });
      const ip = (req.socket && req.socket.remoteAddress) || "unknown";
      if (!ouvirRateOk(ip)) return send(res, 429, { error: "Muitas falas de uma vez — espera um pouquinho." });
      const body = await readBody(req, 4e6);
      const audio = String(body.audio || "");
      const mime = String(body.mime || "audio/webm").split(";")[0];
      if (!audio || audio.length > 3.5e6) return send(res, 400, { error: "Áudio vazio ou grande demais." });
      if (!/^audio\/(webm|ogg|mp4|mpeg|wav|x-m4a|aac)$/.test(mime)) return send(res, 400, { error: "Formato de áudio não aceito." });
      const lang = ["pt-BR","en-US","es-ES","fr-FR","it-IT"].includes(body.lang) ? body.lang : "pt-BR";
      let lastErr = null;
      for (const model of GEMINI_MODELS) {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 8000); /* v2.5: transcrição não pode travar 20s */
          const r = await fetch(geminiUrl(model), {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-goog-api-key": GEMINI_API_KEY },
            body: JSON.stringify({
              contents: [{ role: "user", parts: [
                { text: "Transcreva exatamente o que a pessoa falou neste áudio, no idioma original (provavelmente " + lang + ", podendo misturar português e outro idioma). Responda SOMENTE com a transcrição, sem aspas e sem comentários. Se não houver fala, responda vazio." },
                { inlineData: { mimeType: mime, data: audio } },
              ]}],
              generationConfig: { temperature: 0, maxOutputTokens: 160 },
            }),
            signal: ctrl.signal,
          });
          clearTimeout(timer);
          if (!r.ok) { lastErr = new Error("gemini " + r.status); continue; }
          const data = await r.json();
          const text = data && data.candidates && data.candidates[0] && data.candidates[0].content &&
            data.candidates[0].content.parts && data.candidates[0].content.parts.map((p) => p.text || "").join("").trim();
          return send(res, 200, { ok: true, text: String(text || "").slice(0, 600) });
        } catch (e) { lastErr = e; }
      }
      console.error("[ouvir] transcrição falhou: " + redactKey(lastErr && lastErr.message ? lastErr.message : String(lastErr)).slice(0, 200));
      return send(res, 502, { error: "Não consegui transcrever agora — tenta de novo." });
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
        spokenLang: body.spokenLang || null,
        level: validStudyLevel(body.level),
        levelKind: body.levelKind === "math" ? "math" : "lang",
      });
      if (result.error === "timeout") return send(res, 502, { error: "A IA da Luna demorou demais para responder — tenta de novo." });
      if (result.error === "badkey") return send(res, 502, { error: "A chave da IA não foi aceita pelo Google — precisa conferir a chave no Railway (Variables > GEMINI_API_KEY)." });
      if (result.error === "notfound") return send(res, 502, { error: "Os modelos de IA tentados não foram encontrados pelo Google. Tenta de novo, e se continuar, avisa para conferir os modelos no servidor." });
      if (result.error === "busy") return send(res, 502, { error: "A IA da Luna atingiu o limite de uso gratuito agora — espera um pouquinho e tenta de novo." });
      if (result.error) return send(res, 502, { error: "O Google devolveu um erro agora — tenta de novo daqui a pouco. Se continuar, confere o log do servidor no Railway (Deployments > Logs)." });
      /* v4.0 velocidade: já começa a gerar a voz fixa da resposta enquanto
         ela viaja para o celular; quando o app pedir /api/voz, entra na
         mesma geração (deduplicada) ou pega do cache — sem trocar a voz. */
      const langTts = { en: "en-US", es: "es-ES", fr: "fr-FR", it: "it-IT" }[lang] || "en-US";
      const rateCliente = Number(body.rate) || undefined;
      if (result.reply_pt) audioVozLuna(String(result.reply_pt).slice(0,600), "pt-BR", rateCliente, body.persona).catch(() => {});
      if (result.reply_lang && result.reply_lang !== result.reply_pt) audioVozLuna(String(result.reply_lang).slice(0,600), langTts, rateCliente, body.persona).catch(() => {});
      if (result.correction) audioVozLuna(String(result.correction).slice(0,600), langTts, rateCliente, body.persona).catch(() => {});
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
