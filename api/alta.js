// Menú de la Casa: alta de una casa nueva pagando.
// GET  /api/alta                                   -> {mp, prueba, precio, alias}   qué formas de pago hay
// POST /api/alta {accion: ...}
//   iniciar   {email, casa, metodo: "mp"|"transferencia"}   -> {id, token, ref, initPoint?}   (sin sesión)
//   estado    {id, token}                                    -> estado del alta y, si ya está paga, el código para crear el usuario
// Con sesión de administrador (Authorization: Bearer <token>):
//   altas                       -> {altas: [...]}              las pendientes y las últimas activadas
//   pagada    {id}              -> {codigo, casa}               marcar paga una transferencia: crea la casa
//   descartar {id}              -> {ok}
//   sumar-mes {casa}            -> {hasta}                      registrar un mes pagado por transferencia
//   revisar   {casa}            -> {hasta, mpEstado}            volver a leer de Mercado Pago
const C = require("./_cuentas");
const P = require("./_pagos");
const {redis, send, readBody, sha} = C;
const crypto = require("crypto");

const okEmail = e => /^[^\s@]{1,64}@[^\s@]{1,190}\.[^\s@]{2,}$/.test(e);
const publico = a => ({id: a.id, ref: a.ref, metodo: a.metodo, estado: a.estado, created: a.created, email: a.email, casaNombre: a.casaNombre || "", casa: a.casa || null, mpEstado: a.mpEstado || null});

async function estadoPara(a){
  const out = {id: a.id, ref: a.ref, metodo: a.metodo, estado: a.estado, monto: a.monto || P.precio(), alias: P.alias(), casaNombre: a.casaNombre || ""};
  if (a.estado === "pendiente" && a.metodo === "mp") out.initPoint = a.initPoint || null;
  if (a.estado === "activa" && a.casa) {
    const c = await C.getCasa(a.casa);
    out.pago = P.estadoCasa(c);
    out.usado = !!(c && c.members && c.members.length);
    if (!out.usado) {
      if (!a.codigo || (a.codigoVence || 0) < Date.now() + 86400000) a = await P.nuevoCodigo(a);
      out.codigo = a.codigo; out.codigoVence = a.codigoVence;
    }
  }
  return out;
}

module.exports = async (req, res) => {
  if (!C.ready()) return send(res, 500, {error: "Falta conectar la base Redis (Storage → Upstash) y volver a publicar"});
  try {
    if (req.method === "GET") return send(res, 200, {mp: P.mpReady(), prueba: P.mpTest(), precio: P.precio(), alias: P.alias()});
    if (req.method !== "POST") return send(res, 405, {error: "Método no permitido"});
    const b = readBody(req), accion = String(b.accion || "");

    if (accion === "iniciar") {
      const ip = String(req.headers["x-forwarded-for"] || "").split(",")[0].trim() || "?";
      const rk = "cu:rl:alta:" + sha(ip);
      const n = Number(await redis(["INCR", rk])); if (n === 1) await redis(["EXPIRE", rk, "3600"]);
      if (n > 10) return send(res, 429, {error: "Demasiados intentos. Probá en una hora."});
      const email = String(b.email || "").trim().toLowerCase().slice(0, 254);
      const casaNombre = String(b.casa || "").trim().slice(0, 40);
      const metodo = b.metodo === "transferencia" ? "transferencia" : "mp";
      if (!okEmail(email)) return send(res, 400, {error: "Revisá el mail."});
      if (metodo === "mp" && !P.mpReady()) return send(res, 503, {error: "El pago con Mercado Pago todavía no está habilitado. Podés pagar por transferencia.", sinMP: true});
      const {alta, token} = await P.nuevaAlta({email, casaNombre, metodo});
      if (metodo === "transferencia") return send(res, 200, {id: alta.id, token, ref: alta.ref, monto: P.precio(), alias: P.alias()});
      const url = P.appUrl(req);
      if (!url) return send(res, 400, {error: "No sé la dirección de la app. Falta la variable APP_URL en Vercel."});
      try {
        const initPoint = await P.suscribir(alta, url);
        if (!initPoint) throw new Error("Mercado Pago no devolvió el link de pago");
        return send(res, 200, {id: alta.id, token, ref: alta.ref, initPoint});
      } catch (e) {
        alta.estado = "descartada"; alta.error = String(e.message).slice(0, 200); await P.saveAlta(alta);
        const prueba = /test user|real or test|usuarios? de prueba/i.test(JSON.stringify(e.mp || {}));
        return send(res, 502, {error: prueba ? "Mercado Pago está en modo prueba: el mail tiene que ser el de un usuario de prueba comprador." : "Mercado Pago no respondió bien. Probá de nuevo en un rato, o pagá por transferencia.", detalle: String(e.message).slice(0, 200)});
      }
    }

    if (accion === "estado") {
      let a = await P.getAlta(b.id);
      if (!a || !P.tokOk(a, String(b.token || ""))) { await C.wait(400); return send(res, 404, {error: "No encuentro ese pedido de alta."}); }
      // Al volver de Mercado Pago, pregunta directamente a Mercado Pago (como mucho cada 15 segundos), aunque el aviso no haya llegado.
      if (a.metodo === "mp" && a.estado === "pendiente" && P.mpReady() && Date.now() - (a.ultSync || 0) > 15000) {
        try { a = await P.sincronizar(a); } catch (e) {}
      }
      return send(res, 200, await estadoPara(a));
    }

    const s = await C.auth(req);
    if (!s || !s.user) { await C.wait(300); return send(res, 401, {error: "Tenés que entrar de nuevo"}); }
    if (!s.user.admin) return send(res, 403, {error: "Solo el administrador puede hacer esto."});
    const me = s.user;

    if (accion === "altas") {
      const ids = (await redis(["SMEMBERS", "cu:altas"])) || [];
      const out = [];
      for (const id of ids) {
        const a = await P.getAlta(id);
        if (!a) { await redis(["SREM", "cu:altas", id]); continue; }
        if (a.estado === "descartada") continue;
        if (a.estado === "activa" && Date.now() - (a.activada || 0) > 30 * P.DIA) continue;
        out.push(publico(a));
      }
      out.sort((x, y) => y.created - x.created);
      return send(res, 200, {altas: out, mp: P.mpReady(), prueba: P.mpTest(), precio: P.precio(), alias: P.alias()});
    }

    if (accion === "pagada") {
      const a = await P.getAlta(b.id);
      if (!a || a.estado === "descartada") return send(res, 404, {error: "No encuentro esa alta."});
      if (a.estado === "activa") return send(res, 409, {error: "Esa alta ya está activa."});
      const pago = {id: "tr:" + crypto.randomBytes(6).toString("hex"), monto: P.precio(), fecha: Date.now(), via: "transferencia", por: me.u};
      const x = await P.activar(a, [pago], {metodo: a.metodo});
      return send(res, 200, {codigo: x.codigo, codigoVence: x.codigoVence, casa: x.casa, ref: x.ref, email: x.email});
    }

    if (accion === "descartar") {
      const a = await P.getAlta(b.id);
      if (!a) return send(res, 404, {error: "No encuentro esa alta."});
      if (a.estado === "activa") return send(res, 409, {error: "Esa alta ya está activa: para cortarla, sacá a sus usuarios."});
      a.estado = "descartada"; await P.saveAlta(a);
      return send(res, 200, {ok: true});
    }

    if (accion === "sumar-mes") {
      const id = String(b.casa || "");
      if (id === C.PRINCIPAL) return send(res, 400, {error: "Tu casa no paga."});
      const c = await C.getCasa(id);
      if (!c) return send(res, 404, {error: "No existe esa casa."});
      if (!c.pago) { c.pago = {metodo: "transferencia", pagos: [], hasta: 0}; await C.setJ("cu:casa:" + id, c); }
      const x = await P.sumarPagos(id, [{id: "tr:" + crypto.randomBytes(6).toString("hex"), monto: P.precio(), fecha: Date.now(), via: "transferencia", por: me.u}]);
      return send(res, 200, {hasta: x.pago.hasta, pago: P.estadoCasa(x)});
    }

    if (accion === "revisar") {
      const c = await C.getCasa(String(b.casa || ""));
      if (!c || !c.pago || !c.pago.alta) return send(res, 404, {error: "Esa casa no tiene una suscripción de Mercado Pago."});
      if (!P.mpReady()) return send(res, 503, {error: "Falta la variable MP_ACCESS_TOKEN en Vercel."});
      const a = await P.getAlta(c.pago.alta); if (!a) return send(res, 404, {error: "No encuentro el alta de esa casa."});
      await P.sincronizar(a);
      const c2 = await C.getCasa(c.id);
      return send(res, 200, {pago: P.estadoCasa(c2)});
    }

    return send(res, 400, {error: "Acción desconocida"});
  } catch (e) {
    return send(res, 500, {error: "Algo falló: " + e.message});
  }
};
