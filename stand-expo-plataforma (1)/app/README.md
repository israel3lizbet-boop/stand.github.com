# Stan'd Expo · Pasaporte virtual

Plataforma del pasaporte de 25 puestos: registro, sellos por QR validados en el servidor, premio al completar y panel de administración.
**No necesita `npm install`**: solo Node.js 22.13 o superior (usa el SQLite que ya trae Node).

## Probarlo en tu computadora
```bash
ADMIN_PASSWORD=pon-una-clave-larga node server.js
```
- Sitio: http://localhost:3000
- Panel: http://localhost:3000/admin
- Pruebas automáticas (56 comprobaciones): `node test.js`

## Variables de entorno
| Variable | Para qué |
|---|---|
| `ADMIN_PASSWORD` | **Obligatoria.** Contraseña del panel. Si no la defines, se genera una temporal y se imprime al arrancar. |
| `PUBLIC_URL` | Dirección pública con https, p. ej. `https://pasaporte.standexpo.mx`. Es la que se imprime dentro de los QR. |
| `DATA_DIR` | Carpeta de la base de datos (`pasaporte.db`). En la nube debe ser un **disco persistente**. |
| `TRUST_PROXY=1` | Actívala detrás de Render, Railway, Fly, Nginx… (lee la IP real y detecta https). |
| `PORT` | Puerto (por defecto 3000). |

## Publicarlo (el evento es el 08 DIC 26)
Necesitas un servidor con Node 22+ **y un disco que no se borre** (la base es un archivo). Opciones:
1. **Render / Railway / Fly.io**: sube esta carpeta (o usa el `Dockerfile`), añade un volumen/disco montado en `/data`, define las variables de arriba. Revisa el plan: los discos persistentes suelen requerir plan de pago.
2. **Un VPS**: `node server.js` detrás de Nginx/Caddy con https (por ejemplo con `systemd` o `pm2`).

Orden recomendado: publica → abre `/admin` → pestaña **Puestos y QR** → verifica que la dirección sea la definitiva → **renombra los 25 puestos** con el nombre de cada proyecto → **Imprimir los 25 QR**.
**No imprimas los QR antes de tener el dominio definitivo**: la dirección va dentro del código.

Tus tipografías (Adobe Fonts) solo cargan si el dominio está autorizado en tu proyecto web de Adobe Fonts.

## Cómo funciona
- **Crear cuenta / Iniciar sesión**: crear cuenta pide nombre completo, celular (10 dígitos) y contraseña (mínimo 6 caracteres); iniciar sesión pide celular y contraseña. Un celular = una sola cuenta y se entra desde cualquier dispositivo. Las contraseñas se guardan cifradas (scrypt). Quien la olvide acude al personal: en el panel, detalle del participante → **Restablecer contraseña**.
- **Abrir el sitio**: siempre desde la dirección del servidor (`http://localhost:3000` o tu dominio). Si se abre el archivo `login.html` con doble clic, no hay servidor y el acceso no puede funcionar.
- **QR**: cada puesto tiene un código secreto aleatorio. El QR abre `/s/<código>`; la página llama al servidor, que registra el sello (una sola vez por puesto y persona) con fecha y hora. El navegador nunca decide el progreso.
- **Premio**: al llegar a 25 sellos el estado pasa de `pendiente` a `disponible`. Desde el panel, el personal lo marca como `canjeado`; esa operación solo funciona una vez (un segundo intento se rechaza). Hay "Deshacer canje" por si hubo un error.
- **Panel** (`/admin`): resumen y estadísticas, lista de participantes (búsqueda, filtro, detalle de sellos con hora, canje), CSV, nombres de puestos, QR en SVG y hoja imprimible.

## Seguridad: lo que hace y lo que no
Hace: contraseña de admin con comparación segura y límite de intentos; sesiones aleatorias en cookie HttpOnly; validación de origen y de JSON contra peticiones de otros sitios; límites de intentos por IP y por teléfono; consultas parametrizadas; textos del panel sin HTML inyectable.
No hace (decisión de simplicidad, para un evento de un día):
- No se verifica que el celular sea de quien se registra (no hay código SMS/WhatsApp): alguien podría crear una cuenta con un número ajeno. Para un evento de un día suele bastar; si lo necesitas, el siguiente paso es verificar el número con un código (requiere un proveedor de SMS/WhatsApp).
- Quien fotografíe un QR y lo comparta puede sellar sin estar en el puesto. Si te preocupa, se puede cambiar a QR rotativos en pantalla o limitar el ritmo de escaneo.

## Respaldo
Descarga el CSV desde el panel durante el evento, y copia la carpeta `DATA_DIR` (`pasaporte.db`, `-wal`, `-shm`) al terminar.
