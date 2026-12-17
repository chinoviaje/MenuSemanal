// Menú de la Casa: cobros con Mercado Pago (suscripciones) y altas por transferencia.
// El guion bajo hace que Vercel no lo publique como función: lo usan api/alta, api/mp, api/cuenta, api/base y api/receta.
//
// Variables en Vercel (todas opcionales; sin MP_ACCESS_TOKEN solo funciona el alta por transferencia):
//   MP_ACCESS_TOKEN     Access token de tu aplicación de Mercado Pago (el de prueba empieza con TEST- o APP_USR- de una cuenta de prueba)
//   MP_WEBHOOK_SECRET   Clave secreta de Webhooks de esa aplicación (para comprobar que el aviso viene de Mercado Pago)
//   PRECIO_MES          Precio por casa y por mes, en pesos (4900 si no está)
//   GRACIA_DIAS         Días que la casa sigue andando después de vencer el pago (7 si no está)
//   ALIAS_TRANSFERENCIA Alias para transferencias (chinoviajemp si no está)
//   APP_URL             Dirección pública de la app, ej. https://menusemanal-gamma.vercel.app (si no está, se usa la del pedido)
//
// Claves en Redis:
//   cu:alta:<id>    {id, ref, email, casaNombre, metodo: "mp"|"transferencia", estado: "pendiente"|"activa"|"descartada",
//                    created, tok (sha256 del token de quien la empezó), preapproval, initPoint, casa, codigo, codigoVence, ultSync}
//   cu:altas        set con los ids de las altas
//   cu:altaref:<ref> id del alta (para buscar una transferencia por su referencia)
//   cu:casa:<id>.pago {alta, metodo, email, preapproval, mpEstado, hasta, pagos: [{id, monto, fecha, via}], ultSync}
//   Una casa sin "pago" (la principal y las que invitó el administrador) es de cortesía: siempre anda.
const crypto = require("crypto");
const C = require("./_cuentas");
const {redis, getJ, setJ, sha, newCode, normCode} = C;

const MP = "https://api.mercadopago.com";
const DIA = 86400000;
const ALTA_DIAS = 30;      // un alta sin pagar se borra a los 30 días
const COD_DIAS = 30;       // el código de una casa paga vence a los 30 días (se renueva solo si nadie lo usó)
const precio = () => Math.max(1, Number(process.env.PRECIO_MES || 4900));
const gracia = () => Math.max(0, Number(process.env.GRACIA_DIAS === undefined || process.env.GRACIA_DIAS === "" ? 7 : process.env.GRACIA_DIAS));
const alias = () => String(process.env.ALIAS_TRANSFERENCIA || "chinoviajemp");
const mpToken = () => String(process.env.MP_ACCESS_TOKEN || "").trim();
const mpReady = () => !!mpToken();
const mpTest = () => /^TEST-/.test(mpToken());

// Suma un mes calendario (31 de enero + 1 mes = 28/29 de febrero).
function addMonth(ms){
  const d = new Date(ms), day = d.getUTCDate();
  d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 1);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d.getTime();
}
// Hasta cuándo está pago: cada pago suma un mes desde su fecha, o desde que vencía lo anterior si todavía no había vencido.
function hastaDe(pagos){
  let h = 0;
  for (const p of [...(pagos || [])].sort((a, b) => a.fecha - b.fecha)) h = addMonth(Math.max(h, p.fecha));
  return h;
}
// Estado de una casa para la app y el panel.
function estadoCasa(casa, now){
  now = now || Date.now();
  if (!casa || !casa.pago) return {activa: true, estado: "cortesia"};
  const p = casa.pago, hasta = p.hasta || 0, fin = hasta + gracia() * DIA;
  const estado = now < hasta ? "al-dia" : now < fin ? "en-gracia" : "vencida";
  return {activa: now < fin, estado, hasta, gracia: fin, metodo: p.metodo, mpEstado: p.mpEstado || null, email: p.email || null};
}
async function casaActiva(casaId){
  if (casaId === C.PRINCIPAL) return {activa: true, estado: "cortesia"};
  return estadoCasa(await C.getCasa(casaId));
}

// ---------- Mercado Pago ----------
async function mp(method, path, body, idem){
  const h = {Authorization: "Bearer " + mpToken(), "Content-Type": "application/json"};
  if (idem) h["X-Idempotency-Key"] = idem;
  const r = await fetch(MP + path, {method, headers: h, body: body ? JSON.stringify(body) : undefined});
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error("Mercado Pago " + r.status + ": " + (j.message || j.error || "error")); e.status = r.status; e.mp = j; throw e; }
  return j;
}

// Comprueba la firma x-signature del aviso: HMAC-SHA256 de "id:<data.id>;request-id:<x-request-id>;ts:<ts>;" con la clave secreta de Webhooks.
// data.id va en minúsculas; si falta un dato, esa parte no va.
function firmaOk(headers, dataId, secret){
  const sig = String(headers["x-signature"] || ""), reqId = String(headers["x-request-id"] || "");
  let ts = "", v1 = "";
  for (const part of sig.split(",")) { const [k, v] = part.split("=").map(s => (s || "").trim()); if (k === "ts") ts = v; if (k === "v1") v1 = v; }
  if (!ts || !/^[0-9a-f]{64}$/i.test(v1)) return false;
  const parts = [];
  if (dataId) parts.push("id:" + String(dataId).toLowerCase());
  if (reqId) parts.push("request-id:" + reqId);
  parts.push("ts:" + ts);
  const want = crypto.createHmac("sha256", secret).update(parts.join(";") + ";").digest();
  return crypto.timingSafeEqual(want, Buffer.from(v1, "hex"));
}

// ---------- Altas ----------
function newRef(){ return "MC-" + newCode().replace(/-/g, "").slice(0, 5); }
const getAlta = id => /^[a-f0-9]{16}$/.test(String(id || "")) ? getJ("cu:alta:" + id) : null;
async function saveAlta(a){
  const ttl = a.estado === "activa" ? null : ALTA_DIAS * 86400;
  await setJ("cu:alta:" + a.id, a, ttl);
  await redis(["SADD", "cu:altas", a.id]);
}
// casa: si se pasa, es una renovación de una casa que ya existe (por ejemplo, después de dar de baja la suscripción).
async function nuevaAlta({email, casaNombre, metodo, casa}){
  const id = crypto.randomBytes(8).toString("hex"), token = crypto.randomBytes(24).toString("base64url");
  let ref = newRef();
  for (let i = 0; i < 5 && !(await redis(["SET", "cu:altaref:" + ref, id, "NX", "EX", String(ALTA_DIAS * 86400)])); i++) ref = newRef();
  const a = {id, ref, email, casaNombre, metodo, estado: "pendiente", created: Date.now(), tok: sha(token)};
  if (casa) { a.casa = casa; a.renueva = true; }
  await saveAlta(a);
  return {alta: a, token};
}
const tokOk = (a, t) => !!(a && t && C.same(sha(t), a.tok));

// Crea la suscripción en Mercado Pago y devuelve el link para pagar.
async function suscribir(a, appUrl){
  const body = {
    reason: "Menú de la Casa: suscripción por casa",
    external_reference: a.id,
    payer_email: a.email,
    back_url: appUrl + "/alta/?alta=" + a.id,
    auto_recurring: {frequency: 1, frequency_type: "months", transaction_amount: precio(), currency_id: "ARS"},
    status: "pending"
  };
  const j = await mp("POST", "/preapproval", body, "alta-" + a.id);
  a.preapproval = String(j.id || ""); a.initPoint = String(j.init_point || j.sandbox_init_point || "");
  a.monto = precio();
  await saveAlta(a);
  return a.initPoint;
}

// Activa el alta: crea la casa con sus pagos y un código para que la persona cree su usuario. Si ya estaba activa, suma los pagos.
async function activar(a, pagos, extra){
  const lock = "cu:alta:" + a.id + ":lock";
  for (let i = 0; i < 20 && !(await redis(["SET", lock, "1", "NX", "EX", "20"])); i++) await C.wait(150);
  try {
    a = (await getJ("cu:alta:" + a.id)) || a; // releer: otro aviso pudo haberla activado recién
    if (a.casa) { await sumarPagos(a.casa, pagos, extra); return a; }
    const casaId = crypto.randomBytes(6).toString("hex");
    const pago = Object.assign({alta: a.id, ref: a.ref, metodo: a.metodo, email: a.email, preapproval: a.preapproval || null, mpEstado: null, pagos: []}, extra || {});
    pago.pagos = dedupe(pagos); pago.hasta = hastaDe(pago.pagos);
    await setJ("cu:casa:" + casaId, {id: casaId, name: a.casaNombre || "Casa nueva", members: [], created: Date.now(), pago});
    await redis(["SADD", "cu:casas", casaId]);
    a.casa = casaId; a.estado = "activa"; a.activada = Date.now();
    await nuevoCodigo(a);
    return a;
  } finally { await redis(["DEL", lock]); }
}
function dedupe(pagos){ const m = new Map(); for (const p of pagos || []) if (p && p.id && !m.has(p.id)) m.set(p.id, p); return [...m.values()]; }
async function sumarPagos(casaId, pagos, extra){
  const c = await C.getCasa(casaId); if (!c || !c.pago) return null;
  c.pago = Object.assign(c.pago, extra || {});
  c.pago.pagos = dedupe([...(c.pago.pagos || []), ...(pagos || [])]);
  c.pago.hasta = hastaDe(c.pago.pagos);
  await setJ("cu:casa:" + casaId, c);
  return c;
}
async function nuevoCodigo(a){
  const code = newCode();
  await setJ("cu:inv:" + sha(normCode(code)), {casa: a.casa, by: "pago:" + a.id, created: Date.now()}, COD_DIAS * 86400);
  if (a.codigo) await redis(["DEL", "cu:inv:" + sha(normCode(a.codigo))]);
  a.codigo = code; a.codigoVence = Date.now() + COD_DIAS * DIA;
  await saveAlta(a);
  return a;
}

// Lee de Mercado Pago (nunca del aviso) la suscripción y sus cobros, y actualiza el alta y la casa.
async function sincronizar(a){
  if (!mpReady() || !a || a.metodo !== "mp") return a;
  const extra = {ultSync: Date.now()};
  const ids = new Set();
  let pre = null;
  if (a.preapproval) {
    pre = await mp("GET", "/preapproval/" + encodeURIComponent(a.preapproval));
    if (String(pre.external_reference || "") !== a.id) throw new Error("La suscripción no corresponde a esta alta");
    extra.mpEstado = String(pre.status || "");
    try {
      const s = await mp("GET", "/authorized_payments/search?preapproval_id=" + encodeURIComponent(a.preapproval) + "&limit=50");
      for (const ch of s.results || []) { const pid = ch.payment && ch.payment.id || ch.payment_id; if (pid) ids.add(String(pid)); }
    } catch (e) { /* si falla, quedan los pagos buscados por referencia */ }
  }
  try {
    const s = await mp("GET", "/v1/payments/search?external_reference=" + encodeURIComponent(a.id) + "&sort=date_created&criteria=desc&limit=50");
    for (const p of s.results || []) if (p && p.id) ids.add(String(p.id));
  } catch (e) {}
  const ya = new Set();
  if (a.casa) { const c = await C.getCasa(a.casa); for (const p of (c && c.pago && c.pago.pagos) || []) ya.add(p.id); }
  const monto = Number(pre && pre.auto_recurring && pre.auto_recurring.transaction_amount || a.monto || precio());
  const pagos = [];
  for (const pid of [...ids].slice(0, 40)) {
    if (ya.has("mp:" + pid)) continue;
    const p = await mp("GET", "/v1/payments/" + encodeURIComponent(pid));
    const delPreapproval = String(p.external_reference || "") === a.id || (p.metadata && String(p.metadata.preapproval_id || "") === a.preapproval) || ids.has(String(p.id));
    if (p.status === "approved" && delPreapproval && p.currency_id === "ARS" && Number(p.transaction_amount) >= monto * 0.95) {
      pagos.push({id: "mp:" + p.id, monto: Number(p.transaction_amount), fecha: Date.parse(p.date_approved || p.date_created) || Date.now(), via: "mp"});
    }
  }
  if (!a.casa && pagos.length) return activar(a, pagos, extra);
  if (a.casa) {
    const c = await C.getCasa(a.casa);
    const actual = c && c.pago && c.pago.alta === a.id;
    if (a.renueva && !actual && pagos.length) { // la renovación pagó: desde ahora la casa sigue esta suscripción
      Object.assign(extra, {alta: a.id, ref: a.ref, preapproval: a.preapproval, metodo: "mp", email: a.email, baja: null});
      a.estado = "activa"; a.activada = Date.now();
      await sumarPagos(a.casa, pagos, extra);
    } else if (actual) await sumarPagos(a.casa, pagos, extra);
    else if (pagos.length) await sumarPagos(a.casa, pagos); // una suscripción vieja de la casa: suma lo que cobró, sin cambiar su estado
  }
  a.ultSync = extra.ultSync; a.mpEstado = extra.mpEstado || a.mpEstado || null;
  await saveAlta(a);
  return a;
}

// Del aviso de Mercado Pago saca qué alta revisar. Siempre pregunta a Mercado Pago, nunca cree lo que dice el aviso.
async function altaDeAviso(tipo, id){
  if (!id) return null;
  if (/preapproval/.test(tipo)) { const pre = await mp("GET", "/preapproval/" + encodeURIComponent(id)); return getAlta(pre.external_reference); }
  if (/authorized_payment/.test(tipo)) {
    const ap = await mp("GET", "/authorized_payments/" + encodeURIComponent(id));
    if (!ap.preapproval_id) return null;
    const pre = await mp("GET", "/preapproval/" + encodeURIComponent(ap.preapproval_id)); return getAlta(pre.external_reference);
  }
  if (/payment/.test(tipo)) {
    const p = await mp("GET", "/v1/payments/" + encodeURIComponent(id));
    let a = await getAlta(p.external_reference);
    if (!a && p.metadata && p.metadata.preapproval_id) { const pre = await mp("GET", "/preapproval/" + encodeURIComponent(p.metadata.preapproval_id)); a = await getAlta(pre.external_reference); }
    return a;
  }
  return null;
}

// Dar de baja la suscripción (botón de baja): Mercado Pago deja de cobrar; la casa anda hasta lo pagado más la gracia.
async function darDeBaja(casaId){
  const c = await C.getCasa(casaId);
  if (!c || !c.pago) return {ok: false, error: "Tu casa no tiene una suscripción para dar de baja."};
  if (c.pago.metodo === "mp" && c.pago.preapproval && mpReady()) {
    await mp("PUT", "/preapproval/" + encodeURIComponent(c.pago.preapproval), {status: "cancelled"});
    c.pago.mpEstado = "cancelled";
  }
  c.pago.baja = Date.now();
  await setJ("cu:casa:" + casaId, c);
  return {ok: true, hasta: c.pago.hasta || 0};
}

// Revisa con Mercado Pago una casa paga que está por vencer (como mucho cada 6 horas). Así se renueva aunque se pierda un aviso.
async function revisarSiHaceFalta(casaId){
  try {
    if (!mpReady() || casaId === C.PRINCIPAL) return;
    const c = await C.getCasa(casaId);
    if (!c || !c.pago || c.pago.metodo !== "mp" || !c.pago.alta || c.pago.baja) return;
    if (Date.now() < (c.pago.hasta || 0) - 2 * DIA) return;
    if (Date.now() - (c.pago.ultSync || 0) < 6 * 3600000) return;
    if (!(await redis(["SET", "cu:sync:" + casaId, "1", "NX", "EX", "300"]))) return;
    const a = await getAlta(c.pago.alta); if (a) await sincronizar(a);
  } catch (e) {}
}

function appUrl(req){
  const env = String(process.env.APP_URL || "").replace(/\/+$/, "");
  if (/^https:\/\/[a-z0-9.-]+$/i.test(env)) return env;
  const h = String(req.headers["x-forwarded-host"] || req.headers.host || "").split(",")[0].trim();
  return /^[a-z0-9.-]+(:\d+)?$/i.test(h) ? "https://" + h : "";
}

module.exports = {precio, gracia, alias, mpReady, mpTest, addMonth, hastaDe, estadoCasa, casaActiva, mp, firmaOk,
  getAlta, saveAlta, nuevaAlta, tokOk, suscribir, activar, sumarPagos, nuevoCodigo, sincronizar, altaDeAviso, darDeBaja, revisarSiHaceFalta, appUrl, DIA};
