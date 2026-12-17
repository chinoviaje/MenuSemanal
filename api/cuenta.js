// Menú de la Casa: cuentas de usuario.
// GET  /api/cuenta                         -> {hayUsuarios, claveCasa}  y, con sesión, {yo, casa, recetas}
// POST /api/cuenta {accion: ...}
//   entrar      {usuario, clave}                      -> {token, ...}
//   crear       {codigo, usuario, nombre, clave}      -> {token, ...}   codigo = invitación, o la clave de la casa (MENU_CLAVE)
//   salir                                             -> {ok}
//   contrasena  {actual, nueva}                       -> {ok}
//   invitar     {para: "mi-casa" | "nueva"}           -> {codigo, vence}   "nueva" solo el administrador
//   nombre-casa {nombre}                              -> {ok}
//   casas                                             -> {casas: [...]}   solo el administrador
//   sacar       {usuario}                             -> {ok}   solo el administrador
//   clave-casa  {activa}                              -> {ok}   solo el administrador: si la clave de la casa sirve para crear usuarios
//   baja        {confirmar: true}                     -> {ok, hasta}   dar de baja la suscripción de la casa (cualquier miembro)
//   renovar     {email?}                              -> {id, token, initPoint}   suscribirse de nuevo con Mercado Pago
// Los cobros y las altas pagas están en api/alta.js, api/mp.js y api/_pagos.js.
const C = require("./_cuentas");
const P = require("./_pagos");
const {redis, getJ, setJ, sha, send, wait, normUser, okUser, hashPass, checkPass, newCode, normCode, getUser, getCasa, startSession, auth, anyUser, readBody, PRINCIPAL, CLAVE, INV_DIAS} = C;
const crypto = require("crypto");

const LIMITE = () => Math.max(0, Number(process.env.LIMITE_RECETAS_MES || 20));
const mes = () => new Date().toISOString().slice(0, 7);
async function cfg(){ return (await getJ("cu:cfg")) || {claveCasa: true}; }

async function info(a){
  const casa = await getCasa(a.casa);
  const members = [];
  for (const u of casa.members || []) { const x = await getUser(u); if (x) members.push({usuario: x.u, nombre: x.name, admin: !!x.admin}); }
  const usadas = Number(await redis(["GET", "cu:lim:" + a.casa + ":" + mes()]) || 0);
  return {yo: {usuario: a.user.u, nombre: a.user.name, admin: !!a.user.admin},
    casa: {id: casa.id, nombre: casa.name, miembros: members, pago: casa.pago ? Object.assign(P.estadoCasa(casa), {precio: P.precio(), alias: P.alias(), baja: casa.pago.baja || null, ref: casa.pago.ref || null}) : null},
    recetas: {usadas, limite: a.user.admin ? null : LIMITE()}};
}

async function addMember(casaId, u){
  const c = (await getCasa(casaId)) || {id: casaId, name: "Casa", members: [], created: Date.now()};
  if (!c.members.includes(u)) c.members.push(u);
  if (!c.created) c.created = Date.now();
  await setJ("cu:casa:" + casaId, c);
  await redis(["SADD", "cu:casas", casaId]);
}

module.exports = async (req, res) => {
  if (!C.ready()) return send(res, 500, {error: "Falta conectar la base Redis (Storage → Upstash) y volver a publicar"});
  try {
    if (req.method === "GET") {
      const a = await auth(req);
      const base = {hayUsuarios: await anyUser(), claveCasa: (await cfg()).claveCasa && !!CLAVE};
      if (a && a.user) { await P.revisarSiHaceFalta(a.casa); return send(res, 200, Object.assign(base, await info(a))); }
      return send(res, 200, base);
    }
    if (req.method !== "POST") return send(res, 405, {error: "Método no permitido"});
    const b = readBody(req);
    const accion = String(b.accion || "");

    if (accion === "entrar") {
      const u = normUser(b.usuario);
      const fk = "cu:fail:" + sha(u);
      if (Number(await redis(["GET", fk]) || 0) >= 10) return send(res, 429, {error: "Demasiados intentos. Esperá 15 minutos."});
      const user = okUser(u) ? await getUser(u) : null;
      if (!user || !(await checkPass(user, String(b.clave || "")))) {
        await redis(["INCR", fk]); await redis(["EXPIRE", fk, "900"]); await wait(500);
        return send(res, 401, {error: "Usuario o contraseña incorrectos"});
      }
      await redis(["DEL", fk]);
      const token = await startSession(user);
      return send(res, 200, Object.assign({token}, await info({user, casa: user.casa})));
    }

    if (accion === "crear") {
      const u = normUser(b.usuario), nombre = String(b.nombre || "").trim().slice(0, 40) || u, pass = String(b.clave || "");
      if (!okUser(u)) return send(res, 400, {error: "El usuario va de 3 a 30 letras o números, sin espacios ni tildes (podés usar . _ -)."});
      if (pass.length < 6) return send(res, 400, {error: "La contraseña tiene que tener al menos 6 caracteres."});
      const code = String(b.codigo || "").trim();
      if (!code) return send(res, 400, {error: "Falta el código de invitación."});
      // ¿Es la clave de la casa o una invitación?
      let casaId = null, invKey = null;
      const c = await cfg();
      if (CLAVE && C.same(code, CLAVE)) {
        if (!c.claveCasa && (await anyUser())) { await wait(500); return send(res, 401, {error: "La clave de la casa ya no sirve para crear usuarios. Pedí una invitación."}); }
        casaId = PRINCIPAL;
      } else {
        invKey = "cu:inv:" + sha(normCode(code));
        const inv = await getJ(invKey);
        if (!inv) { await wait(500); return send(res, 401, {error: "Ese código no existe o ya venció."}); }
        casaId = inv.casa === "nueva" ? crypto.randomBytes(6).toString("hex") : inv.casa;
      }
      const first = !(await anyUser());
      const user = {u, name: nombre, salt: crypto.randomBytes(16).toString("hex"), casa: casaId, admin: first, created: Date.now()};
      user.hash = await hashPass(pass, user.salt);
      const ok = await redis(["SET", "cu:user:" + u, JSON.stringify(user), "NX"]);
      if (!ok) return send(res, 409, {error: "Ese usuario ya existe. Elegí otro."});
      if (invKey) await redis(["DEL", invKey]);
      await redis(["SADD", "cu:users", u]);
      if (casaId !== PRINCIPAL && !(await getJ("cu:casa:" + casaId))) await setJ("cu:casa:" + casaId, {id: casaId, name: "Casa de " + nombre, members: [], created: Date.now()});
      await addMember(casaId, u);
      const token = await startSession(user);
      return send(res, 200, Object.assign({token, nueva: true}, await info({user, casa: casaId})));
    }

    const a = await auth(req);
    if (!a || !a.user) { await wait(300); return send(res, 401, {error: "Tenés que entrar de nuevo"}); }
    const me = a.user;

    if (accion === "salir") { await redis(["DEL", "cu:ses:" + sha(a.token)]); return send(res, 200, {ok: true}); }

    if (accion === "contrasena") {
      if (!(await checkPass(me, String(b.actual || "")))) { await wait(500); return send(res, 401, {error: "La contraseña actual no es correcta"}); }
      const n = String(b.nueva || "");
      if (n.length < 6) return send(res, 400, {error: "La contraseña nueva tiene que tener al menos 6 caracteres."});
      me.salt = crypto.randomBytes(16).toString("hex"); me.hash = await hashPass(n, me.salt);
      await setJ("cu:user:" + me.u, me);
      return send(res, 200, {ok: true});
    }

    if (accion === "invitar") {
      const para = b.para === "nueva" ? "nueva" : "mi-casa";
      if (para === "nueva" && !me.admin) return send(res, 403, {error: "Solo el administrador puede invitar a una casa nueva."});
      const code = newCode();
      await setJ("cu:inv:" + sha(normCode(code)), {casa: para === "nueva" ? "nueva" : me.casa, by: me.u, created: Date.now()}, INV_DIAS * 86400);
      return send(res, 200, {codigo: code, vence: Date.now() + INV_DIAS * 86400000, para});
    }

    if (accion === "baja") {
      if (b.confirmar !== true) return send(res, 400, {error: "Falta confirmar la baja."});
      const r = await P.darDeBaja(me.casa);
      return send(res, r.ok ? 200 : 400, r);
    }

    if (accion === "renovar") { // volver a suscribirse con Mercado Pago (la casa sigue siendo la misma)
      if (me.casa === PRINCIPAL) return send(res, 400, {error: "Tu casa no paga."});
      if (!P.mpReady()) return send(res, 503, {error: "El pago con Mercado Pago todavía no está habilitado."});
      const c = await getCasa(me.casa);
      if (!c || !c.pago) return send(res, 400, {error: "Tu casa no tiene una suscripción."});
      if (c.pago.metodo === "mp" && c.pago.mpEstado === "authorized" && !c.pago.baja) return send(res, 409, {error: "Tu suscripción ya está activa."});
      const email = String(b.email || c.pago.email || "").trim().toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return send(res, 400, {error: "Revisá el mail."});
      const url = P.appUrl(req);
      const {alta, token} = await P.nuevaAlta({email, casaNombre: c.name, metodo: "mp", casa: me.casa});
      try { const initPoint = await P.suscribir(alta, url); return send(res, 200, {id: alta.id, token, initPoint}); }
      catch (e) { alta.estado = "descartada"; await P.saveAlta(alta); return send(res, 502, {error: "Mercado Pago no respondió bien. Probá de nuevo en un rato."}); }
    }

    if (accion === "nombre-casa") {
      const n = String(b.nombre || "").trim().slice(0, 40);
      if (!n) return send(res, 400, {error: "Escribí un nombre"});
      const c = await getCasa(me.casa); c.name = n; await setJ("cu:casa:" + me.casa, c); await redis(["SADD", "cu:casas", me.casa]);
      return send(res, 200, {ok: true});
    }

    if (!me.admin) return send(res, 403, {error: "Solo el administrador puede hacer esto."});

    if (accion === "casas") {
      const ids = (await redis(["SMEMBERS", "cu:casas"])) || [];
      const out = [];
      for (const id of ids) {
        const c = await getCasa(id); if (!c) continue;
        const ms = [];
        for (const u of c.members || []) { const x = await getUser(u); if (x) ms.push({usuario: x.u, nombre: x.name, admin: !!x.admin}); }
        out.push({id, nombre: c.name, miembros: ms, recetasMes: Number(await redis(["GET", "cu:lim:" + id + ":" + mes()]) || 0),
          pago: c.pago ? Object.assign(P.estadoCasa(c), {pagos: (c.pago.pagos || []).length, baja: c.pago.baja || null, suscripcion: !!c.pago.preapproval}) : null});
      }
      return send(res, 200, {casas: out, limite: LIMITE(), claveCasa: (await cfg()).claveCasa});
    }

    if (accion === "sacar") {
      const u = normUser(b.usuario);
      if (u === me.u) return send(res, 400, {error: "No te podés sacar a vos mismo."});
      const x = await getUser(u);
      if (!x) return send(res, 404, {error: "No existe ese usuario"});
      const c = await getCasa(x.casa);
      if (c) { c.members = (c.members || []).filter(m => m !== u); await setJ("cu:casa:" + c.id, c); }
      await redis(["DEL", "cu:user:" + u]); await redis(["SREM", "cu:users", u]);
      return send(res, 200, {ok: true}); // sus sesiones dejan de servir porque el usuario ya no existe
    }

    if (accion === "clave-casa") {
      const c = await cfg(); c.claveCasa = !!b.activa; await setJ("cu:cfg", c);
      return send(res, 200, {ok: true});
    }

    return send(res, 400, {error: "Acción desconocida"});
  } catch (e) {
    return send(res, 500, {error: "No pude usar la base: " + e.message});
  }
};
