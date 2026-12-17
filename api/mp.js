// Menú de la Casa: avisos (webhooks) de Mercado Pago.
// Configurar en Mercado Pago → Tus integraciones → tu aplicación → Webhooks:
//   URL: https://<tu-app>/api/mp     Eventos: "Planes y suscripciones" y "Pagos"
// El aviso solo dice "mirá tal cosa": la firma se comprueba con MP_WEBHOOK_SECRET y después se le pregunta a Mercado Pago
// qué pasó de verdad (api/_pagos.js → sincronizar). Repetir un aviso no cambia nada: el resultado sale siempre de Mercado Pago.
const C = require("./_cuentas");
const P = require("./_pagos");
const {send, readBody} = C;

module.exports = async (req, res) => {
  if (req.method === "GET") return send(res, 200, {app: "menu-de-la-casa", mp: P.mpReady(), firma: !!process.env.MP_WEBHOOK_SECRET});
  if (req.method !== "POST") return send(res, 405, {error: "Método no permitido"});
  const q = req.query || Object.fromEntries(new URL(req.url, "http://x").searchParams);
  const b = readBody(req);
  const tipo = String(b.type || q.type || b.topic || q.topic || "");
  const id = String(q["data.id"] || (b.data && b.data.id) || q.id || b.id || "").slice(0, 80);
  const secret = String(process.env.MP_WEBHOOK_SECRET || "");
  if (secret) {
    let ok = false; try { ok = P.firmaOk(req.headers, q["data.id"] || (b.data && b.data.id) || "", secret); } catch (e) {}
    if (!ok) return send(res, 401, {error: "Firma inválida"});
  }
  if (!P.mpReady() || !C.ready()) return send(res, 200, {ok: true, ignorado: "sin configurar"});
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) return send(res, 200, {ok: true, ignorado: "sin id"});
  try {
    const a = await P.altaDeAviso(tipo, id);
    if (!a) return send(res, 200, {ok: true, ignorado: "no es de esta app"});
    const x = await P.sincronizar(a);
    return send(res, 200, {ok: true, alta: x.id, estado: x.estado});
  } catch (e) {
    // 404 de Mercado Pago (por ejemplo el aviso de prueba del panel): no hay nada que reintentar.
    if (e.status === 404) return send(res, 200, {ok: true, ignorado: "no existe en Mercado Pago"});
    return send(res, 500, {error: "No pude revisar el pago: " + e.message}); // Mercado Pago lo vuelve a mandar más tarde
  }
};
