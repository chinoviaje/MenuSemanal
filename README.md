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

## Página de presentación
- `presentacion/index.html` es la landing para mostrar la app a quien se quiera suscribir (en Vercel: `/presentacion`). La app sigue en `/` (`index.html`), así no cambian los links ni lo que ya está en la pantalla de inicio.
- Para completar cuando esté decidido: el precio y el link de Mercado Pago o el alias (están marcados con comentarios `PRECIO`, `MERCADO PAGO` y `TRANSFERENCIA`).
