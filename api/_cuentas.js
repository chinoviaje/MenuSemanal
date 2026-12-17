// Menú de la Casa: usuarios, sesiones y casas, guardados en el mismo Upstash Redis que la base.
// El guion bajo del nombre hace que Vercel no lo publique como función: lo usan api/base, api/cuenta y api/receta.
//
// Claves en Redis:
//   cu:user:<usuario>        {u, name, salt, hash, casa, admin, created}
//   cu:ses:<sha256(token)>   usuario (vence a los 180 días)
//   cu:casa:<id>             {id, name, members: [usuario], created}
//   cu:casas                 set con los ids de las casas
//   cu:inv:<sha256(código)>  {casa: id | "nueva", by, created}  (vence a los 14 días, sirve una vez)
//   cu:lim:<casa>:<AAAA-MM>  recetas cargadas con Claude ese mes
// La casa "principal" usa las claves de siempre (menu:base, menu:rev, menu:copia:DIA), así tus datos no se mueven.
const crypto = require("crypto");

const URL_ = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
const TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
const CLAVE = process.env.MENU_CLAVE || "";
const PRINCIPAL = "principal";
const SES_DIAS = 180, INV_DIAS = 14;

async function redis(cmd){
  const r = await fetch(URL_, {method: "POST", headers: {Authorization: "Bearer " + TOKEN, "Content-Type": "application/json"}, body: JSON.stringify(cmd)});
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) throw new Error(j.error || "Redis " + r.status);
  return j.result;
}
const getJ = async k => { const v = await redis(["GET", k]); if (!v) return null; try { return typeof v === "string" ? JSON.parse(v) : v; } catch (e) { return null; } };
const setJ = (k, v, ex) => redis(ex ? ["SET", k, JSON.stringify(v), "EX", String(ex)] : ["SET", k, JSON.stringify(v)]);

const sha = s => crypto.createHash("sha256").update(String(s)).digest("hex");
const same = (a, b) => { const x = crypto.createHash("sha256").update(String(a)).digest(), y = crypto.createHash("sha256").update(String(b)).digest(); return crypto.timingSafeEqual(x, y); };
const send = (res, code, data) => { res.statusCode = code; res.setHeader("Content-Type", "application/json; charset=utf-8"); res.setHeader("Cache-Control", "no-store"); res.end(typeof data === "string" ? data : JSON.stringify(data)); };
const wait = ms => new Promise(r => setTimeout(r, ms));

const normUser = u => String(u || "").trim().toLowerCase();
const okUser = u => /^[a-z0-9._-]{3,30}$/.test(u);
function hashPass(pass, salt){
  return new Promise((ok, ko) => crypto.scrypt(String(pass), salt, 32, {N: 16384, r: 8, p: 1}, (e, k) => e ? ko(e) : ok(k.toString("hex"))));
}
async function checkPass(user, pass){
  const h = await hashPass(pass, user.salt);
  return crypto.timingSafeEqual(Buffer.from(h, "hex"), Buffer.from(user.hash, "hex"));
}
const newToken = () => crypto.randomBytes(32).toString("base64url");
// Código de invitación legible: 3 grupos de 4 letras/números, sin los que se confunden (0/O, 1/I/L).
function newCode(){
  const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; const b = crypto.randomBytes(12);
  let s = ""; for (let i = 0; i < 12; i++) { s += abc[b[i] % abc.length]; if (i === 3 || i === 7) s += "-"; }
  return s;
}
const normCode = c => String(c || "").toUpperCase().replace(/[^A-Z0-9]/g, "");

// Dónde vive la base de cada casa. La principal sigue en las claves de antes.
function baseKeys(casa){
  if (casa === PRINCIPAL) return {rev: "menu:rev", doc: "menu:base", copia: "menu:copia:"};
  return {rev: "cu:c:" + casa + ":rev", doc: "cu:c:" + casa + ":base", copia: "cu:c:" + casa + ":copia:"};
}

async function getUser(u){ return getJ("cu:user:" + normUser(u)); }
async function getCasa(id){
  const c = await getJ("cu:casa:" + id);
  if (c) return c;
  if (id === PRINCIPAL) return {id: PRINCIPAL, name: "Mi casa", members: [], created: 0};
  return null;
}
// La sesión guarda también cuándo se creó el usuario: si lo sacan y alguien crea otro con el mismo nombre, las sesiones viejas no sirven.
async function startSession(user){
  const t = newToken();
  await redis(["SET", "cu:ses:" + sha(t), user.u + "|" + user.created, "EX", String(SES_DIAS * 86400)]);
  return t;
}
// Devuelve {user, casa, token} o null. Acepta "Authorization: Bearer <token>".
// La clave de la casa (MENU_CLAVE) ya no abre la base: solo sirve, si está permitido, como código para crear un usuario en la casa principal.
async function auth(req){
  const h = String(req.headers["authorization"] || "");
  const m = h.match(/^Bearer\s+([A-Za-z0-9_-]{20,})$/);
  if (m) {
    const v = String(await redis(["GET", "cu:ses:" + sha(m[1])]) || "");
    const [u, created] = v.split("|");
    if (!u) return null;
    const user = await getUser(u);
    if (!user || !user.casa || String(user.created) !== created) return null;
    return {user, casa: user.casa, token: m[1]};
  }
  return null;
}
async function anyUser(){ return Number(await redis(["SCARD", "cu:users"]) || 0) > 0; }

function readBody(req){
  let b = req.body;
  if (typeof b === "string") { try { b = JSON.parse(b); } catch (e) { b = null; } }
  return b && typeof b === "object" ? b : {};
}
const ready = () => !!(URL_ && TOKEN);

module.exports = {redis, getJ, setJ, sha, same, send, wait, normUser, okUser, hashPass, checkPass, newCode, normCode,
  baseKeys, getUser, getCasa, startSession, auth, anyUser, readBody, ready, PRINCIPAL, CLAVE, INV_DIAS};
