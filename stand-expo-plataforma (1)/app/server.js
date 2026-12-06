'use strict';
/**
 * Stan'd Expo · Pasaporte virtual
 * Servidor sin dependencias externas: solo Node 22.13+ (usa node:sqlite).
 *
 * Variables de entorno:
 *   PORT              puerto (por defecto 3000)
 *   DATA_DIR          carpeta de la base de datos (por defecto ./data). En producción debe ser un disco persistente.
 *   ADMIN_PASSWORD    contraseña del panel /admin  (OBLIGATORIA en producción)
 *   PUBLIC_URL        dirección pública, p. ej. https://pasaporte.standexpo.mx  (se usa dentro de los QR)
 *   TRUST_PROXY=1     si está detrás de un proxy (Render, Railway, Fly…) para leer la IP real y detectar HTTPS
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { qrSvg } = require('./qr');

const PORT = parseInt(process.env.PORT, 10) || 3000;
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const PUBLIC_DIR = path.join(__dirname, 'public');
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const TOTAL = 25;
const DIAS_SESION = 30;

let ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || '';
if (!ADMIN_PASSWORD) {
  ADMIN_PASSWORD = crypto.randomBytes(9).toString('base64url');
  console.log('\n⚠  No definiste ADMIN_PASSWORD. Contraseña temporal del panel /admin: ' + ADMIN_PASSWORD + '\n');
}

// ───────────────────────── Base de datos ─────────────────────────
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'pasaporte.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 5000;

  CREATE TABLE IF NOT EXISTS participantes (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre        TEXT NOT NULL,
    nombre_norm   TEXT NOT NULL,
    telefono      TEXT NOT NULL UNIQUE,
    creado        TEXT NOT NULL,
    estado_premio TEXT NOT NULL DEFAULT 'pendiente' CHECK (estado_premio IN ('pendiente','disponible','canjeada')),
    completado_en TEXT,
    canjeado_en   TEXT
  );
  CREATE TABLE IF NOT EXISTS puestos (
    numero      INTEGER PRIMARY KEY CHECK (numero BETWEEN 1 AND ${TOTAL}),
    nombre      TEXT NOT NULL,
    token       TEXT NOT NULL UNIQUE,
    actualizado TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS escaneos (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    participante_id INTEGER NOT NULL REFERENCES participantes(id) ON DELETE CASCADE,
    puesto_numero   INTEGER NOT NULL REFERENCES puestos(numero),
    fecha           TEXT NOT NULL,
    UNIQUE (participante_id, puesto_numero)
  );
  CREATE TABLE IF NOT EXISTS sesiones (
    token_hash      TEXT PRIMARY KEY,
    participante_id INTEGER NOT NULL REFERENCES participantes(id) ON DELETE CASCADE,
    creada          TEXT NOT NULL,
    expira          TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_escaneos_puesto ON escaneos(puesto_numero);
`);

// Migración: contraseña de cada participante (bases creadas antes de existir esta columna)
if (!db.prepare('PRAGMA table_info(participantes)').all().some((c) => c.name === 'clave_hash')) {
  db.exec('ALTER TABLE participantes ADD COLUMN clave_hash TEXT');
}

const ahora = () => new Date().toISOString();
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Contraseñas: scrypt con sal aleatoria (nunca se guardan en texto)
function scryptAsync(clave, sal) {
  return new Promise((resolve, reject) => crypto.scrypt(clave, sal, 32, { N: 16384, r: 8, p: 1 }, (e, k) => (e ? reject(e) : resolve(k))));
}
async function hashClave(clave) {
  const sal = crypto.randomBytes(16);
  return 'scrypt$' + sal.toString('base64') + '$' + (await scryptAsync(clave, sal)).toString('base64');
}
async function verificarClave(clave, guardado) {
  const [tipo, sal, hash] = String(guardado || '').split('$');
  if (tipo !== 'scrypt' || !sal || !hash) return false;
  const esperado = Buffer.from(hash, 'base64');
  const obtenido = await scryptAsync(clave, Buffer.from(sal, 'base64'));
  return esperado.length === obtenido.length && crypto.timingSafeEqual(esperado, obtenido);
}
function validarClave(c) {
  if (typeof c !== 'string' || c.length < 6) return 'La contraseña debe tener al menos 6 caracteres.';
  if (c.length > 100) return 'La contraseña es demasiado larga.';
  return null;
}
const tokenNuevo = (n = 16) => crypto.randomBytes(n).toString('base64url');

// 25 puestos con QR único (se crean una sola vez)
{
  const hay = db.prepare('SELECT COUNT(*) AS c FROM puestos').get().c;
  if (hay < TOTAL) {
    const ins = db.prepare('INSERT OR IGNORE INTO puestos (numero, nombre, token, actualizado) VALUES (?, ?, ?, ?)');
    for (let n = 1; n <= TOTAL; n++) ins.run(n, 'Puesto ' + n, tokenNuevo(), ahora());
  }
}

function transaccion(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch (_) { /* ya cerrada */ }
    throw e;
  }
}

// ───────────────────────── Utilidades ─────────────────────────
const normalizar = (s) => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/\s+/g, ' ').trim();
const limpiarNombre = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const soloDigitos = (s) => String(s || '').replace(/\D/g, '');

function validarNombre(n) {
  if (n.length < 5 || n.length > 80) return 'Escribe tu nombre completo.';
  if (!/^[\p{L}\p{M}][\p{L}\p{M}'.\- ]*$/u.test(n)) return 'El nombre solo puede llevar letras.';
  if (n.split(' ').filter((p) => p.length > 0).length < 2) return 'Escribe tu nombre completo (nombre y apellido).';
  return null;
}
function normalizarTelefono(t) {
  let d = soloDigitos(t);
  if (d.length === 12 && d.startsWith('52')) d = d.slice(2);
  return d.length === 10 ? d : null;
}

function ipDe(req) {
  if (TRUST_PROXY) {
    const xf = req.headers['x-forwarded-for'];
    if (xf) return String(xf).split(',')[0].trim();
  }
  return req.socket.remoteAddress || '0.0.0.0';
}
function esHttps(req) {
  return PUBLIC_URL.startsWith('https://') || (TRUST_PROXY && req.headers['x-forwarded-proto'] === 'https');
}
function urlBase(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = TRUST_PROXY && req.headers['x-forwarded-proto'] ? req.headers['x-forwarded-proto'] : 'http';
  const host = (TRUST_PROXY && req.headers['x-forwarded-host']) || req.headers.host;
  return proto + '://' + host;
}

function cookies(req) {
  const out = {};
  for (const par of String(req.headers.cookie || '').split(';')) {
    const i = par.indexOf('=');
    if (i > 0) out[par.slice(0, i).trim()] = decodeURIComponent(par.slice(i + 1).trim());
  }
  return out;
}
function poneCookie(res, req, nombre, valor, { maxAge, sameSite = 'Lax' }) {
  const partes = [`${nombre}=${encodeURIComponent(valor)}`, 'Path=/', 'HttpOnly', `SameSite=${sameSite}`, `Max-Age=${maxAge}`];
  if (esHttps(req)) partes.push('Secure');
  const previas = res.getHeader('Set-Cookie');
  const lista = previas ? [].concat(previas) : [];
  lista.push(partes.join('; '));
  res.setHeader('Set-Cookie', lista);
}

// Limitador de intentos en memoria
const cubetas = new Map();
function limitar(clave, max, ventanaMs) {
  const t = Date.now();
  let c = cubetas.get(clave);
  if (!c || c.reinicio < t) { c = { n: 0, reinicio: t + ventanaMs }; cubetas.set(clave, c); }
  c.n++;
  return c.n <= max;
}
setInterval(() => { const t = Date.now(); for (const [k, v] of cubetas) if (v.reinicio < t) cubetas.delete(k); }, 60_000).unref();

class HttpError extends Error { constructor(estado, mensaje) { super(mensaje); this.estado = estado; } }

function enviarJson(res, estado, obj) {
  const cuerpo = JSON.stringify(obj);
  res.writeHead(estado, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(cuerpo);
}
function leerJson(req) {
  return new Promise((resolve, reject) => {
    if (!/^application\/json/i.test(req.headers['content-type'] || '')) return reject(new HttpError(415, 'Se esperaba JSON.'));
    let tam = 0;
    const partes = [];
    req.on('data', (c) => {
      tam += c.length;
      if (tam > 10_000) { reject(new HttpError(413, 'Solicitud demasiado grande.')); req.destroy(); return; }
      partes.push(c);
    });
    req.on('end', () => {
      try { resolve(partes.length ? JSON.parse(Buffer.concat(partes).toString('utf8')) : {}); }
      catch (_) { reject(new HttpError(400, 'JSON inválido.')); }
    });
    req.on('error', reject);
  });
}

// ───────────────────────── Sesiones de participantes ─────────────────────────
function crearSesion(res, req, participanteId) {
  const token = tokenNuevo(32);
  const t = Date.now();
  db.prepare('INSERT INTO sesiones (token_hash, participante_id, creada, expira) VALUES (?, ?, ?, ?)')
    .run(sha(token), participanteId, new Date(t).toISOString(), new Date(t + DIAS_SESION * 864e5).toISOString());
  poneCookie(res, req, 'sid', token, { maxAge: DIAS_SESION * 86400 });
}
function participanteActual(req) {
  const token = cookies(req).sid;
  if (!token) return null;
  return db.prepare(`
    SELECT p.* FROM sesiones s JOIN participantes p ON p.id = s.participante_id
    WHERE s.token_hash = ? AND s.expira > ?`).get(sha(token), ahora()) || null;
}

// ───────────────────────── Sesión de administración ─────────────────────────
const sesionesAdmin = new Map(); // hash -> expira (ms)
function esAdmin(req) {
  const token = cookies(req).asid;
  if (!token) return false;
  const h = sha(token);
  const exp = sesionesAdmin.get(h);
  if (!exp || exp < Date.now()) { sesionesAdmin.delete(h); return false; }
  return true;
}
function igualesSeguro(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ───────────────────────── Lógica del pasaporte ─────────────────────────
function estadoDe(p) {
  const sellos = db.prepare(`
    SELECT e.puesto_numero AS numero, pu.nombre, e.fecha
    FROM escaneos e JOIN puestos pu ON pu.numero = e.puesto_numero
    WHERE e.participante_id = ? ORDER BY e.fecha, e.id`).all(p.id).map((r) => ({ ...r }));
  return {
    nombre: p.nombre,
    telefono_final: p.telefono.slice(-4),
    total: TOTAL,
    cuenta: sellos.length,
    sellos,
    premio: { estado: p.estado_premio, completado_en: p.completado_en, canjeado_en: p.canjeado_en },
  };
}

function registrarEscaneo(p, token) {
  const puesto = db.prepare('SELECT numero, nombre FROM puestos WHERE token = ?').get(token);
  if (!puesto) return null;
  return transaccion(() => {
    const t = ahora();
    const r = db.prepare('INSERT OR IGNORE INTO escaneos (participante_id, puesto_numero, fecha) VALUES (?, ?, ?)').run(p.id, puesto.numero, t);
    const nuevo = Number(r.changes) === 1;
    const cuenta = db.prepare('SELECT COUNT(*) AS c FROM escaneos WHERE participante_id = ?').get(p.id).c;
    if (cuenta >= TOTAL) {
      db.prepare(`UPDATE participantes SET estado_premio = 'disponible', completado_en = ?
                  WHERE id = ? AND estado_premio = 'pendiente'`).run(t, p.id);
    }
    const premio = db.prepare('SELECT estado_premio FROM participantes WHERE id = ?').get(p.id).estado_premio;
    return { nuevo, puesto: { numero: puesto.numero, nombre: puesto.nombre }, cuenta, total: TOTAL, completo: cuenta >= TOTAL, premio: premio };
  });
}

// ───────────────────────── Rutas de la API ─────────────────────────
async function api(req, res, url) {
  const ruta = url.pathname;
  const metodo = req.method;

  // Protección contra peticiones de otros sitios
  if (metodo !== 'GET' && metodo !== 'HEAD') {
    const origen = req.headers.origin;
    if (origen) {
      let host;
      try { host = new URL(origen).host; } catch (_) { host = ''; }
      const propio = (TRUST_PROXY && req.headers['x-forwarded-host']) || req.headers.host;
      if (host !== propio) throw new HttpError(403, 'Origen no permitido.');
    }
  }

  // ----- Participantes -----
  // Crear cuenta: nombre completo + celular + contraseña
  if (ruta === '/api/registro' && metodo === 'POST') {
    if (!limitar('registro:' + ipDe(req), 20, 10 * 60_000)) throw new HttpError(429, 'Demasiados intentos. Espera unos minutos.');
    const cuerpo = await leerJson(req);
    const nombre = limpiarNombre(cuerpo.nombre);
    const errNombre = validarNombre(nombre);
    if (errNombre) throw new HttpError(400, errNombre);
    const telefono = normalizarTelefono(cuerpo.telefono);
    if (!telefono) throw new HttpError(400, 'Escribe tu número de celular a 10 dígitos.');
    const errClave = validarClave(cuerpo.clave);
    if (errClave) throw new HttpError(400, errClave);

    const existente = db.prepare('SELECT * FROM participantes WHERE telefono = ?').get(telefono);
    if (existente) {
      // Cuentas creadas antes de existir contraseñas: pueden "reclamarla" con el mismo nombre
      if (!existente.clave_hash && existente.nombre_norm === normalizar(nombre) && limitar('tel:' + telefono, 6, 15 * 60_000)) {
        const h = await hashClave(cuerpo.clave);
        const r = db.prepare('UPDATE participantes SET clave_hash = ? WHERE id = ? AND clave_hash IS NULL').run(h, existente.id);
        if (Number(r.changes) === 1) {
          crearSesion(res, req, existente.id);
          return enviarJson(res, 200, { ok: true, nuevo: false, nombre: existente.nombre });
        }
      }
      throw new HttpError(409, 'Este número ya tiene una cuenta. Usa "Iniciar sesión".');
    }
    try {
      const h = await hashClave(cuerpo.clave);
      const r = db.prepare('INSERT INTO participantes (nombre, nombre_norm, telefono, creado, clave_hash) VALUES (?, ?, ?, ?, ?)')
        .run(nombre, normalizar(nombre), telefono, ahora(), h);
      crearSesion(res, req, Number(r.lastInsertRowid));
      return enviarJson(res, 201, { ok: true, nuevo: true, nombre });
    } catch (e) {
      if (/UNIQUE/i.test(String(e.message))) throw new HttpError(409, 'Este número ya tiene una cuenta. Usa "Iniciar sesión".');
      throw e;
    }
  }

  // Iniciar sesión: celular + contraseña
  if (ruta === '/api/login' && metodo === 'POST') {
    if (!limitar('login:' + ipDe(req), 30, 10 * 60_000)) throw new HttpError(429, 'Demasiados intentos. Espera unos minutos.');
    const cuerpo = await leerJson(req);
    const telefono = normalizarTelefono(cuerpo.telefono);
    if (!telefono) throw new HttpError(400, 'Escribe tu número de celular a 10 dígitos.');
    if (typeof cuerpo.clave !== 'string' || !cuerpo.clave || cuerpo.clave.length > 100) throw new HttpError(400, 'Escribe tu contraseña.');
    if (!limitar('tel:' + telefono, 8, 15 * 60_000)) throw new HttpError(429, 'Demasiados intentos con este número. Espera 15 minutos.');
    const p = db.prepare('SELECT * FROM participantes WHERE telefono = ?').get(telefono);
    // Se calcula el hash aunque el usuario no exista, para no revelar qué números están registrados
    const bien = p && p.clave_hash ? await verificarClave(cuerpo.clave, p.clave_hash) : (await scryptAsync(cuerpo.clave, Buffer.alloc(16)), false);
    if (!bien) {
      if (p && !p.clave_hash) throw new HttpError(401, 'Tu cuenta aún no tiene contraseña. Ve a "Crear cuenta" con el mismo nombre y número para crearla.');
      throw new HttpError(401, 'Teléfono o contraseña incorrectos.');
    }
    crearSesion(res, req, p.id);
    return enviarJson(res, 200, { ok: true, nuevo: false, nombre: p.nombre });
  }

  if (ruta === '/api/salir' && metodo === 'POST') {
    const token = cookies(req).sid;
    if (token) db.prepare('DELETE FROM sesiones WHERE token_hash = ?').run(sha(token));
    poneCookie(res, req, 'sid', '', { maxAge: 0 });
    return enviarJson(res, 200, { ok: true });
  }

  if (ruta === '/api/yo' && metodo === 'GET') {
    const p = participanteActual(req);
    if (!p) throw new HttpError(401, 'Sin sesión.');
    return enviarJson(res, 200, estadoDe(p));
  }

  if (ruta === '/api/escanear' && metodo === 'POST') {
    const p = participanteActual(req);
    if (!p) throw new HttpError(401, 'Inicia sesión para sellar tu pasaporte.');
    if (!limitar('scan:' + p.id, 40, 60_000)) throw new HttpError(429, 'Vas muy rápido. Espera un momento.');
    const cuerpo = await leerJson(req);
    const token = String(cuerpo.token || '');
    if (!/^[A-Za-z0-9_-]{10,64}$/.test(token)) throw new HttpError(404, 'Este código QR no es válido.');
    const r = registrarEscaneo(p, token);
    if (!r) throw new HttpError(404, 'Este código QR no es válido.');
    return enviarJson(res, 200, r);
  }

  // ----- Administración -----
  if (ruta === '/api/admin/entrar' && metodo === 'POST') {
    if (!limitar('admin:' + ipDe(req), 8, 10 * 60_000)) throw new HttpError(429, 'Demasiados intentos. Espera unos minutos.');
    const cuerpo = await leerJson(req);
    if (!igualesSeguro(cuerpo.clave || '', ADMIN_PASSWORD)) throw new HttpError(401, 'Contraseña incorrecta.');
    const token = tokenNuevo(32);
    sesionesAdmin.set(sha(token), Date.now() + 12 * 3600_000);
    poneCookie(res, req, 'asid', token, { maxAge: 12 * 3600, sameSite: 'Strict' });
    return enviarJson(res, 200, { ok: true });
  }
  if (ruta.startsWith('/api/admin/')) {
    if (!esAdmin(req)) throw new HttpError(401, 'Acceso restringido.');
    return admin(req, res, url);
  }

  throw new HttpError(404, 'No encontrado.');
}

function filaParticipante(r) {
  return {
    id: Number(r.id), nombre: r.nombre, telefono: r.telefono, creado: r.creado,
    sellos: Number(r.sellos), ultimo_sello: r.ultimo_sello || null,
    premio: r.estado_premio, completado_en: r.completado_en, canjeado_en: r.canjeado_en,
  };
}
const SELECT_PART = `
  SELECT p.*, (SELECT COUNT(*) FROM escaneos e WHERE e.participante_id = p.id) AS sellos,
         (SELECT MAX(fecha) FROM escaneos e WHERE e.participante_id = p.id) AS ultimo_sello
  FROM participantes p`;

async function admin(req, res, url) {
  const ruta = url.pathname.replace('/api/admin', '');
  const metodo = req.method;
  let m;

  if (ruta === '/sesion' && metodo === 'GET') return enviarJson(res, 200, { ok: true });

  if (ruta === '/salir' && metodo === 'POST') {
    const token = cookies(req).asid;
    if (token) sesionesAdmin.delete(sha(token));
    poneCookie(res, req, 'asid', '', { maxAge: 0, sameSite: 'Strict' });
    return enviarJson(res, 200, { ok: true });
  }

  if (ruta === '/resumen' && metodo === 'GET') {
    const n = (sql, ...a) => Number(db.prepare(sql).get(...a).c);
    const registrados = n('SELECT COUNT(*) c FROM participantes');
    const conSellos = n('SELECT COUNT(DISTINCT participante_id) c FROM escaneos');
    const totalEscaneos = n('SELECT COUNT(*) c FROM escaneos');
    const porPuesto = db.prepare(`
      SELECT pu.numero, pu.nombre, COUNT(e.id) AS visitas
      FROM puestos pu LEFT JOIN escaneos e ON e.puesto_numero = pu.numero
      GROUP BY pu.numero ORDER BY pu.numero`).all().map((r) => ({ numero: Number(r.numero), nombre: r.nombre, visitas: Number(r.visitas) }));
    const porHora = db.prepare(`
      SELECT substr(fecha, 1, 13) AS hora, COUNT(*) AS escaneos
      FROM escaneos GROUP BY hora ORDER BY hora`).all().map((r) => ({ hora: r.hora + ':00:00Z', escaneos: Number(r.escaneos) }));
    const distribucion = db.prepare(`
      SELECT c AS sellos, COUNT(*) AS personas FROM (
        SELECT (SELECT COUNT(*) FROM escaneos e WHERE e.participante_id = p.id) AS c FROM participantes p
      ) GROUP BY c ORDER BY c`).all().map((r) => ({ sellos: Number(r.sellos), personas: Number(r.personas) }));
    return enviarJson(res, 200, {
      total_puestos: TOTAL,
      registrados,
      con_algun_sello: conSellos,
      completaron: n("SELECT COUNT(*) c FROM participantes WHERE estado_premio IN ('disponible','canjeada')"),
      disponibles: n("SELECT COUNT(*) c FROM participantes WHERE estado_premio = 'disponible'"),
      canjeadas: n("SELECT COUNT(*) c FROM participantes WHERE estado_premio = 'canjeada'"),
      total_escaneos: totalEscaneos,
      promedio_sellos: registrados ? Math.round((totalEscaneos / registrados) * 10) / 10 : 0,
      por_puesto: porPuesto,
      por_hora: porHora,
      distribucion,
    });
  }

  if (ruta === '/participantes' && metodo === 'GET') {
    const q = (url.searchParams.get('q') || '').trim();
    const estado = url.searchParams.get('estado') || '';
    const donde = [];
    const args = [];
    if (q) {
      donde.push('(p.nombre_norm LIKE ? OR p.telefono LIKE ?)');
      args.push('%' + normalizar(q).replace(/[%_]/g, '') + '%', '%' + soloDigitos(q) + '%');
      if (!soloDigitos(q)) args[1] = '__sin_digitos__';
    }
    if (['pendiente', 'disponible', 'canjeada'].includes(estado)) { donde.push('p.estado_premio = ?'); args.push(estado); }
    const lim = Math.min(1000, parseInt(url.searchParams.get('limite'), 10) || 500);
    const filas = db.prepare(`${SELECT_PART} ${donde.length ? 'WHERE ' + donde.join(' AND ') : ''}
      ORDER BY (p.estado_premio = 'disponible') DESC, sellos DESC, p.creado DESC LIMIT ?`).all(...args, lim);
    return enviarJson(res, 200, { participantes: filas.map(filaParticipante) });
  }

  if ((m = ruta.match(/^\/participantes\/(\d+)$/)) && metodo === 'GET') {
    const p = db.prepare(`${SELECT_PART} WHERE p.id = ?`).get(Number(m[1]));
    if (!p) throw new HttpError(404, 'Participante no encontrado.');
    const sellos = db.prepare(`
      SELECT e.puesto_numero AS numero, pu.nombre, e.fecha FROM escaneos e
      JOIN puestos pu ON pu.numero = e.puesto_numero WHERE e.participante_id = ? ORDER BY e.fecha`).all(p.id).map((r) => ({ ...r }));
    return enviarJson(res, 200, { ...filaParticipante(p), detalle: sellos });
  }

  if ((m = ruta.match(/^\/participantes\/(\d+)\/(canjear|revertir)$/)) && metodo === 'POST') {
    const id = Number(m[1]);
    let r;
    if (m[2] === 'canjear') {
      // Solo cambia si está "disponible": un segundo intento no encuentra fila y falla.
      r = db.prepare("UPDATE participantes SET estado_premio = 'canjeada', canjeado_en = ? WHERE id = ? AND estado_premio = 'disponible'").run(ahora(), id);
      if (Number(r.changes) !== 1) throw new HttpError(409, 'Este premio no está disponible para canjear (ya fue canjeado o aún no completa el pasaporte).');
    } else {
      r = db.prepare("UPDATE participantes SET estado_premio = 'disponible', canjeado_en = NULL WHERE id = ? AND estado_premio = 'canjeada'").run(id);
      if (Number(r.changes) !== 1) throw new HttpError(409, 'Este premio no está marcado como canjeado.');
    }
    const p = db.prepare(`${SELECT_PART} WHERE p.id = ?`).get(id);
    return enviarJson(res, 200, filaParticipante(p));
  }

  // Restablecer contraseña (quien la olvidó acude al personal)
  if ((m = ruta.match(/^\/participantes\/(\d+)\/clave$/)) && metodo === 'POST') {
    const cuerpo = await leerJson(req);
    const errClave = validarClave(cuerpo.clave);
    if (errClave) throw new HttpError(400, errClave);
    const id = Number(m[1]);
    const h = await hashClave(cuerpo.clave);
    const r = db.prepare('UPDATE participantes SET clave_hash = ? WHERE id = ?').run(h, id);
    if (Number(r.changes) !== 1) throw new HttpError(404, 'Participante no encontrado.');
    db.prepare('DELETE FROM sesiones WHERE participante_id = ?').run(id); // cierra sus sesiones abiertas
    return enviarJson(res, 200, { ok: true });
  }

  if (ruta === '/puestos' && metodo === 'GET') {
    const base = urlBase(req);
    const filas = db.prepare(`
      SELECT pu.*, COUNT(e.id) AS visitas FROM puestos pu LEFT JOIN escaneos e ON e.puesto_numero = pu.numero
      GROUP BY pu.numero ORDER BY pu.numero`).all();
    return enviarJson(res, 200, {
      base,
      puestos: filas.map((r) => ({ numero: Number(r.numero), nombre: r.nombre, visitas: Number(r.visitas), url: base + '/s/' + r.token })),
    });
  }

  if ((m = ruta.match(/^\/puestos\/(\d+)$/)) && metodo === 'POST') {
    const cuerpo = await leerJson(req);
    const nombre = limpiarNombre(cuerpo.nombre).slice(0, 80);
    if (!nombre) throw new HttpError(400, 'El nombre no puede estar vacío.');
    const r = db.prepare('UPDATE puestos SET nombre = ?, actualizado = ? WHERE numero = ?').run(nombre, ahora(), Number(m[1]));
    if (Number(r.changes) !== 1) throw new HttpError(404, 'Puesto no encontrado.');
    return enviarJson(res, 200, { ok: true, nombre });
  }

  if ((m = ruta.match(/^\/puestos\/(\d+)\/regenerar$/)) && metodo === 'POST') {
    const r = db.prepare('UPDATE puestos SET token = ?, actualizado = ? WHERE numero = ?').run(tokenNuevo(), ahora(), Number(m[1]));
    if (Number(r.changes) !== 1) throw new HttpError(404, 'Puesto no encontrado.');
    return enviarJson(res, 200, { ok: true });
  }

  if ((m = ruta.match(/^\/qr\/(\d+)\.svg$/)) && metodo === 'GET') {
    const pu = db.prepare('SELECT token FROM puestos WHERE numero = ?').get(Number(m[1]));
    if (!pu) throw new HttpError(404, 'Puesto no encontrado.');
    const svg = qrSvg(urlBase(req) + '/s/' + pu.token, { modulo: 10, margen: 4 });
    res.writeHead(200, { 'Content-Type': 'image/svg+xml; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(svg);
  }

  if (ruta === '/exportar.csv' && metodo === 'GET') {
    const filas = db.prepare(`${SELECT_PART} ORDER BY p.creado`).all();
    const esc = (v) => {
      let s = v == null ? '' : String(v);
      if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // evita fórmulas al abrir en Excel
      return '"' + s.replace(/"/g, '""') + '"';
    };
    const lineas = [['id', 'nombre', 'telefono', 'registrado', 'sellos', 'premio', 'completado', 'canjeado'].join(',')];
    for (const r of filas) lineas.push([r.id, r.nombre, r.telefono, r.creado, r.sellos, r.estado_premio, r.completado_en, r.canjeado_en].map(esc).join(','));
    res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': 'attachment; filename="participantes-stand-expo.csv"', 'Cache-Control': 'no-store' });
    return res.end('﻿' + lineas.join('\r\n'));
  }

  throw new HttpError(404, 'No encontrado.');
}

// ───────────────────────── Archivos estáticos ─────────────────────────
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8',
};

function estatico(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (/^\/s\/[A-Za-z0-9_-]+\/?$/.test(p)) p = '/escanear.html'; // enlace del QR
  else if (p === '/admin' || p === '/admin/') p = '/admin/index.html';
  else if (p.endsWith('/')) p += 'index.html';
  const archivo = path.normalize(path.join(PUBLIC_DIR, p));
  if (!archivo.startsWith(PUBLIC_DIR + path.sep) && archivo !== PUBLIC_DIR) throw new HttpError(403, 'Prohibido.');
  let st;
  try { st = fs.statSync(archivo); } catch (_) { throw new HttpError(404, 'No encontrado.'); }
  if (!st.isFile()) throw new HttpError(404, 'No encontrado.');
  const ext = path.extname(archivo).toLowerCase();
  const tipo = MIME[ext];
  if (!tipo) throw new HttpError(404, 'No encontrado.');
  const cache = ext === '.html' ? 'no-cache' : 'public, max-age=86400';
  res.writeHead(200, { 'Content-Type': tipo, 'Content-Length': st.size, 'Cache-Control': cache });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(archivo).pipe(res);
}

// ───────────────────────── Servidor ─────────────────────────
const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  try {
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname.startsWith('/api/')) return await api(req, res, url);
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Método no permitido.');
    return estatico(req, res, url);
  } catch (e) {
    if (res.headersSent) return res.end();
    const estado = e instanceof HttpError ? e.estado : 500;
    if (estado === 500) console.error(e);
    const msg = e instanceof HttpError ? e.message : 'Error interno.';
    if (req.url.startsWith('/api/')) return enviarJson(res, estado, { ok: false, error: msg });
    res.writeHead(estado, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${estado}</title>
<body style="font-family:system-ui;background:#1E1D1D;color:#F4F3E9;display:grid;place-content:center;min-height:100vh;text-align:center;margin:0">
<h1 style="margin:0 0 8px">${estado}</h1><p>${msg}</p><p><a style="color:#ff5500" href="/">Ir al inicio</a></p></body>`);
  }
});

if (require.main === module) {
  server.listen(PORT, () => console.log(`Stan'd Expo · pasaporte escuchando en http://localhost:${PORT}  (panel: /admin)`));
}
module.exports = { server, db };
