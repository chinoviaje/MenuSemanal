# MenuSemanal
Organiza el menús semanal para la comida.

## Usuarios y casas (versión en Vercel)
- Cada **casa** tiene sus propias recetas, menú y lista de compras. Una casa puede tener varios miembros, que ven y cambian lo mismo.
- Se entra con **usuario y contraseña**. Para crear un usuario hace falta un **código de invitación** (sirve una vez y vence a los 14 días), que se genera en *Más → Tus datos → Tu cuenta*:
  - «Invitar a mi casa»: la persona entra a tu casa.
  - «Invitar a una casa nueva» (solo el administrador): la persona arranca su propia casa, con las recetas de base.
- **Primera vez**: el primer usuario se crea con la clave de la casa de siempre (`MENU_CLAVE`) y queda como administrador. Sus datos de siempre quedan en su casa («principal»). Mientras el administrador no lo apague, la clave de la casa sirve para que otros creen su usuario en esa casa.
- El administrador ve todas las casas y usuarios, puede sacar a alguien y apagar la clave de la casa.
- **Recetas con Claude**: cada casa puede cargar hasta 20 por mes (variable `LIMITE_RECETAS_MES` en Vercel). El administrador no tiene límite.

Archivos: `api/cuenta.js` (usuarios y sesiones), `api/base.js` (la base de cada casa), `api/receta.js` (cargar recetas con Claude), `api/_cuentas.js` (código compartido; no es una función). Todo se guarda en el Upstash Redis del proyecto.

## Cobro y alta de casas nuevas
- **`/alta`** es la página para suscribirse ($4.900 por mes por casa, variable `PRECIO_MES`). La persona pone su mail y elige:
  - **Mercado Pago**: se crea una suscripción mensual. Cuando Mercado Pago aprueba el cobro, la casa se crea sola y en esa misma página aparece el código para crear el usuario (la app lo abre ya cargado). Cada mes que cobra, se suma un mes.
  - **Transferencia** al alias (`ALIAS_TRANSFERENCIA`, chinoviajemp): le damos una referencia (MC-XXXXX) para el concepto. El administrador la ve en *Tu cuenta → Ver todas las casas y usuarios → Altas pendientes*, toca «Marcar pagado» y la casa queda con un mes. Para los meses siguientes: «Sumar un mes».
- Si el pago vence, la casa tiene `GRACIA_DIAS` (7) días más. Después puede ver sus datos pero no guardar cambios ni cargar recetas con Claude. La casa principal y las que invitó el administrador no pagan.
- En *Tu cuenta* cada casa ve hasta cuándo pagó, puede dar de baja la suscripción (Mercado Pago deja de cobrar) o volver a pagar.
- Mercado Pago: `MP_ACCESS_TOKEN` (access token de la aplicación; el de prueba no cobra de verdad) y `MP_WEBHOOK_SECRET` (clave secreta de Webhooks). En la aplicación de Mercado Pago, Webhooks → URL `https://<tu-app>/api/mp`, eventos «Planes y suscripciones» y «Pagos». Sin `MP_ACCESS_TOKEN` solo funciona la transferencia.
- Archivos: `api/alta.js` (alta y panel), `api/mp.js` (avisos de Mercado Pago), `api/_pagos.js` (lógica compartida). El aviso nunca se cree solo: se comprueba la firma y se le pregunta a Mercado Pago qué pasó.

## Página de presentación
- `presentacion/index.html` es la landing para mostrar la app a quien se quiera suscribir (en Vercel: `/presentacion`). La app sigue en `/` (`index.html`), así no cambian los links ni lo que ya está en la pantalla de inicio.
- Para completar cuando esté decidido: el precio y el link de Mercado Pago o el alias (están marcados con comentarios `PRECIO`, `MERCADO PAGO` y `TRANSFERENCIA`).
