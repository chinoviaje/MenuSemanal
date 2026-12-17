// Menú de la Casa: guarda la base de cada casa en Upstash Redis (Vercel Marketplace). Sin dependencias.
// GET  /api/base?ping=1            -> {"app":"menu-de-la-casa","cuentas":true}   (sin sesión)
// GET  /api/base                   -> {"rev":N,"savedAt":T,"state":{...}}   (header Authorization: Bearer <token de api/cuenta>)
// GET  /api/base?since=N           -> {"rev":N,"same":true} si no cambió
// PUT  /api/base {state, baseRev}  -> {"rev":N+1} | 409 con la versión actual si otro dispositivo guardó antes
// Cada casa tiene su propia base. La casa "principal" usa las claves de siempre (menu:base, menu:rev).
const C = require("./_cuentas");
const P = require("./_pagos");
const {redis, send} = C;
const COPIAS_DIAS = 30;

// Guarda solo si nadie guardó antes (rev igual), en un paso atómico. Además deja una copia por día.
const SAVE = `
local rev = tonumber(redis.call('GET', KEYS[1]) or '0')
if ARGV[1] ~= '' and tonumber(ARGV[1]) ~= rev then return {0, rev} end
local cur = redis.call('GET', KEYS[2])
if cur then redis.call('SET', KEYS[3], cur, 'NX', 'EX', tonumber(ARGV[4])) end
local nrev = rev + 1
redis.call('SET', KEYS[2], '{"rev":' .. nrev .. ',"savedAt":' .. ARGV[3] .. ',"state":' .. ARGV[2] .. '}')
redis.call('SET', KEYS[1], nrev)
return {1, nrev}`;


module.exports = async (req, res) => {
  const q = req.query || Object.fromEntries(new URL(req.url, "http://x").searchParams);
  if (req.method === "GET" && q.ping) return send(res, 200, {app: "menu-de-la-casa", ok: true, cuentas: true});
  if (!C.ready()) return send(res, 500, {error: "Falta conectar la base Redis (Storage → Upstash) y volver a publicar"});
  try {
    const a = await C.auth(req);
    if (!a) { await C.wait(500); return send(res, 401, {error: "Tenés que entrar con tu usuario"}); }
    const {rev: K_REV, doc: K_DOC, copia: K_COPIA} = C.baseKeys(a.casa);
    if (req.method === "GET") {
      if (q.since !== undefined) { const rev = Number(await redis(["GET", K_REV]) || 0); if (rev === Number(q.since)) return send(res, 200, {rev, same: true}); }
      const doc = await redis(["GET", K_DOC]);
      return send(res, 200, doc || {rev: 0, state: null});
    }
    if (req.method === "PUT" || req.method === "POST") {
      // Casa paga con el pago vencido (más los días de gracia): se puede ver, pero no guardar cambios.
      const est = await P.casaActiva(a.casa);
      if (!est.activa) return send(res, 402, {error: "La suscripción de tu casa venció. Renovala para volver a guardar cambios.", pago: est});
      let body = req.body;
      if (typeof body === "string") body = JSON.parse(body);
      if (!body || typeof body.state !== "object" || body.state === null || Array.isArray(body.state)) return send(res, 400, {error: "Formato inválido"});
      const st = JSON.stringify(body.state);
      const base = body.baseRev === null || body.baseRev === undefined ? "" : String(Number(body.baseRev));
      const day = new Date().toISOString().slice(0, 10);
      const now = Math.floor(Date.now() / 1000);
      const [ok, rev] = await redis(["EVAL", SAVE, "3", K_REV, K_DOC, K_COPIA + day, base, st, String(now), String(COPIAS_DIAS * 86400)]);
      if (!ok) return send(res, 409, await redis(["GET", K_DOC]));
      return send(res, 200, {rev, savedAt: now});
    }
    return send(res, 405, {error: "Método no permitido"});
  } catch (e) {
    return send(res, 500, {error: "No pude usar la base: " + e.message});
  }
};
