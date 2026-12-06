'use strict';
// Pruebas de extremo a extremo: levanta el servidor con una base temporal y ejercita todo el flujo.
// Uso: node test.js
const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const PORT = 3900 + Math.floor(Math.random() * 90);
const BASE = 'http://127.0.0.1:' + PORT;
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'standexpo-'));
const CLAVE = 'clave-de-prueba-123';
let proc;

let ok = 0, fallos = 0;
function check(cond, texto) {
  if (cond) { ok++; console.log('  ✓', texto); } else { fallos++; console.log('  ✗ FALLO:', texto); }
}

class Cliente {
  constructor() { this.cookies = {}; }
  async req(metodo, ruta, cuerpo, extra = {}) {
    const headers = { ...(extra.headers || {}) };
    if (cuerpo !== undefined && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
    const c = Object.entries(this.cookies).map(([k, v]) => k + '=' + v).join('; ');
    if (c) headers.Cookie = c;
    const r = await fetch(BASE + ruta, { method: metodo, headers, body: cuerpo === undefined ? undefined : (typeof cuerpo === 'string' ? cuerpo : JSON.stringify(cuerpo)), redirect: 'manual' });
    for (const sc of r.headers.getSetCookie()) {
      const [par] = sc.split(';');
      const i = par.indexOf('=');
      const k = par.slice(0, i), v = par.slice(i + 1);
      if (/Max-Age=0/i.test(sc)) delete this.cookies[k]; else this.cookies[k] = v;
    }
    const texto = await r.text();
    let json = null;
    try { json = JSON.parse(texto); } catch (_) { /* no es JSON */ }
    return { estado: r.status, json, texto, headers: r.headers };
  }
}

function iniciar() {
  proc = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
    env: { ...process.env, PORT: String(PORT), DATA_DIR: DATA, ADMIN_PASSWORD: CLAVE, NODE_NO_WARNINGS: '1' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  return new Promise((resolve, reject) => {
    proc.stdout.on('data', (d) => { if (String(d).includes('escuchando')) resolve(); });
    proc.on('exit', (c) => reject(new Error('El servidor se cerró: ' + c)));
    setTimeout(() => reject(new Error('El servidor no arrancó')), 8000);
  });
}
function detener() { return new Promise((r) => { proc.removeAllListeners('exit'); proc.on('exit', r); proc.kill(); }); }

function crudo(ruta) { // petición sin normalizar la ruta (para probar ../)
  return new Promise((resolve) => {
    const r = http.request({ host: '127.0.0.1', port: PORT, path: ruta, method: 'GET' }, (res) => { res.resume(); resolve(res.statusCode); });
    r.end();
  });
}

(async () => {
  await iniciar();
  console.log('\nRegistro');
  const ana = new Cliente();
  const CLAVE_ANA = 'MiClave-2026';
  let r = await ana.req('POST', '/api/registro', { nombre: 'Ana', telefono: '8711234567', clave: CLAVE_ANA });
  check(r.estado === 400, 'rechaza nombre sin apellido');
  r = await ana.req('POST', '/api/registro', { nombre: '=cmd|calc Pérez', telefono: '8711234567', clave: CLAVE_ANA });
  check(r.estado === 400, 'rechaza nombres que empiezan con símbolos');
  r = await ana.req('POST', '/api/registro', { nombre: 'Ana Pérez', telefono: '123', clave: CLAVE_ANA });
  check(r.estado === 400, 'rechaza teléfono inválido');
  r = await ana.req('POST', '/api/registro', { nombre: 'Ana Pérez', telefono: '8711234567', clave: '123' });
  check(r.estado === 400, 'rechaza contraseña de menos de 6 caracteres');
  r = await ana.req('POST', '/api/registro', { nombre: 'Ana Pérez López', telefono: '871 123 4567', clave: CLAVE_ANA });
  check(r.estado === 201 && r.json.nuevo === true, 'crea cuenta nueva con contraseña');
  check(/HttpOnly/i.test(r.headers.get('set-cookie') || ''), 'la cookie de sesión es HttpOnly');
  r = await ana.req('GET', '/api/yo');
  check(r.estado === 200 && r.json.cuenta === 0 && r.json.premio.estado === 'pendiente', 'el pasaporte empieza vacío');

  console.log('\nTeléfono único / otro dispositivo');
  const otro = new Cliente();
  r = await otro.req('POST', '/api/registro', { nombre: 'Otra Persona', telefono: '8711234567', clave: 'otraclave1' });
  check(r.estado === 409, 'crear cuenta con un teléfono ya registrado: rechazado');
  r = await otro.req('POST', '/api/login', { telefono: '8711234567', clave: 'incorrecta1' });
  check(r.estado === 401 && !otro.cookies.sid, 'contraseña incorrecta: no inicia sesión');
  const msgMala = r.json.error;
  r = await otro.req('POST', '/api/login', { telefono: '8799999999', clave: 'incorrecta1' });
  check(r.estado === 401 && r.json.error === msgMala, 'teléfono inexistente da el mismo mensaje (no revela quién está registrado)');
  r = await otro.req('POST', '/api/login', { telefono: '+52 871 123 4567', clave: CLAVE_ANA });
  check(r.estado === 200 && r.json.nuevo === false && !!otro.cookies.sid, 'iniciar sesión con contraseña (otro dispositivo) sin duplicar la cuenta');
  const n = await ana.req('GET', '/api/admin/sesion');
  check(n.estado === 401, 'sin sesión de admin no se entra a /api/admin');

  console.log('\nAdministración');
  const adm = new Cliente();
  r = await adm.req('POST', '/api/admin/entrar', { clave: 'incorrecta' });
  check(r.estado === 401, 'contraseña incorrecta rechazada');
  r = await adm.req('POST', '/api/admin/entrar', { clave: CLAVE });
  check(r.estado === 200, 'contraseña correcta');
  check(/SameSite=Strict/i.test(r.headers.get('set-cookie') || ''), 'cookie de admin SameSite=Strict');
  r = await adm.req('GET', '/api/admin/puestos');
  const puestos = r.json.puestos;
  check(puestos.length === 25 && new Set(puestos.map((p) => p.url)).size === 25, '25 puestos con QR únicos');
  const tokenDe = (num) => puestos[num - 1].url.split('/s/')[1];
  r = await adm.req('POST', '/api/admin/puestos/3', { nombre: 'Marca <b>Café</b>' });
  check(r.estado === 200, 'renombra un puesto');

  console.log('\nEscaneo de QR');
  const sinSesion = new Cliente();
  r = await sinSesion.req('POST', '/api/escanear', { token: tokenDe(1) });
  check(r.estado === 401, 'escanear sin sesión: 401');
  r = await ana.req('POST', '/api/escanear', { token: 'tokeninventado123456' });
  check(r.estado === 404, 'QR inventado: 404');
  r = await ana.req('POST', '/api/escanear', { token: tokenDe(1) });
  check(r.estado === 200 && r.json.nuevo === true && r.json.cuenta === 1, 'primer escaneo suma 1');
  r = await ana.req('POST', '/api/escanear', { token: tokenDe(1) });
  check(r.json.nuevo === false && r.json.cuenta === 1, 'escanear el mismo puesto otra vez NO suma');
  r = await otro.req('GET', '/api/yo');
  check(r.json.cuenta === 1, 'el progreso se ve desde otro dispositivo');
  r = await ana.req('GET', '/s/' + tokenDe(2));
  check(r.estado === 200 && /\/api\/escanear/.test(r.texto), 'la URL del QR (/s/token) sirve la página de escaneo');

  console.log('\nConcurrencia (anti-duplicados)');
  const rapida = new Cliente();
  await rapida.req('POST', '/api/registro', { nombre: 'Rápida Prueba', telefono: '8710000001', clave: 'clave-rapida' });
  const rs = await Promise.all(Array.from({ length: 20 }, () => rapida.req('POST', '/api/escanear', { token: tokenDe(5) })));
  r = await rapida.req('GET', '/api/yo');
  check(r.json.cuenta === 1 && rs.filter((x) => x.json && x.json.nuevo).length === 1, '20 escaneos simultáneos del mismo QR suman una sola vez');

  console.log('\nRecompensa');
  for (let i = 2; i <= 24; i++) await ana.req('POST', '/api/escanear', { token: tokenDe(i) });
  r = await ana.req('GET', '/api/yo');
  check(r.json.cuenta === 24 && r.json.premio.estado === 'pendiente', '24 sellos: premio aún pendiente');
  r = await adm.req('POST', '/api/admin/participantes/1/canjear');
  check(r.estado === 409, 'no se puede canjear sin completar');
  r = await ana.req('POST', '/api/escanear', { token: tokenDe(25) });
  check(r.json.completo === true && r.json.premio === 'disponible', 'el sello 25 desbloquea el premio');
  const completado = (await ana.req('GET', '/api/yo')).json.premio.completado_en;
  await ana.req('POST', '/api/escanear', { token: tokenDe(25) });
  check((await ana.req('GET', '/api/yo')).json.premio.completado_en === completado, 'la fecha de completado no cambia al re-escanear');
  r = await adm.req('GET', '/api/admin/participantes?estado=disponible');
  check(r.json.participantes.length === 1 && r.json.participantes[0].nombre === 'Ana Pérez López', 'el panel lista a quien tiene premio disponible');
  const id = r.json.participantes[0].id;
  const intentos = await Promise.all(Array.from({ length: 10 }, () => adm.req('POST', '/api/admin/participantes/' + id + '/canjear')));
  check(intentos.filter((x) => x.estado === 200).length === 1 && intentos.filter((x) => x.estado === 409).length === 9, '10 canjes simultáneos: solo 1 se acepta');
  check((await ana.req('GET', '/api/yo')).json.premio.estado === 'canjeada', 'el participante ve su premio como canjeado');
  r = await ana.req('POST', '/api/admin/participantes/' + id + '/canjear', {});
  check(r.estado === 401, 'un participante no puede canjearse a sí mismo');
  r = await adm.req('POST', '/api/admin/participantes/' + id + '/revertir');
  check(r.estado === 200 && r.json.premio === 'disponible', 'el admin puede deshacer un canje por error');

  console.log('\nEstadísticas y exportación');
  r = await adm.req('GET', '/api/admin/resumen');
  check(r.json.registrados === 2 && r.json.completaron === 1 && r.json.total_escaneos === 26 && r.json.por_puesto.length === 25, 'resumen coherente');
  r = await adm.req('GET', '/api/admin/exportar.csv');
  check(r.estado === 200 && /Ana Pérez López/.test(r.texto), 'CSV exportable');
  r = await adm.req('GET', '/api/admin/qr/7.svg');
  check(r.estado === 200 && r.texto.startsWith('<svg'), 'QR en SVG por puesto');
  fs.writeFileSync(path.join(DATA, 'puestos.json'), JSON.stringify(puestos.map((p) => p.url)));

  console.log('\nContraseñas');
  const idAna = (await adm.req('GET', '/api/admin/participantes?q=8711234567')).json.participantes[0].id;
  r = await adm.req('POST', '/api/admin/participantes/' + idAna + '/clave', { clave: '123' });
  check(r.estado === 400, 'el admin no puede poner una contraseña débil');
  r = await ana.req('POST', '/api/admin/participantes/' + idAna + '/clave', { clave: 'NuevaClave-9' });
  check(r.estado === 401, 'un participante no puede restablecer contraseñas');
  r = await adm.req('POST', '/api/admin/participantes/' + idAna + '/clave', { clave: 'NuevaClave-9' });
  check(r.estado === 200, 'el admin restablece la contraseña de un participante');
  check((await ana.req('GET', '/api/yo')).estado === 401, 'al restablecerla se cierran sus sesiones abiertas');
  const reloj = new Cliente();
  r = await reloj.req('POST', '/api/login', { telefono: '8711234567', clave: CLAVE_ANA });
  check(r.estado === 401, 'la contraseña anterior ya no sirve');
  r = await reloj.req('POST', '/api/login', { telefono: '8711234567', clave: 'NuevaClave-9' });
  check(r.estado === 200, 'la contraseña nueva sí');
  Object.assign(ana.cookies, reloj.cookies);
  {
    // cuenta creada antes de existir contraseñas: la reclama con el mismo nombre
    const { DatabaseSync } = require('node:sqlite');
    const d2 = new DatabaseSync(path.join(DATA, 'pasaporte.db'));
    d2.prepare("INSERT INTO participantes (nombre, nombre_norm, telefono, creado) VALUES ('Luis Antiguo Prueba', 'luis antiguo prueba', '8712223333', ?)").run(new Date().toISOString());
    d2.close();
    const luis = new Cliente();
    r = await luis.req('POST', '/api/login', { telefono: '8712223333', clave: 'lo-que-sea' });
    check(r.estado === 401 && /Crear cuenta/.test(r.json.error), 'cuenta antigua sin contraseña: se le indica cómo crearla');
    r = await luis.req('POST', '/api/registro', { nombre: 'Otro Nombre', telefono: '8712223333', clave: 'secreto-123' });
    check(r.estado === 409, 'no se puede reclamar una cuenta antigua con otro nombre');
    r = await luis.req('POST', '/api/registro', { nombre: 'luis antiguo prueba', telefono: '8712223333', clave: 'secreto-123' });
    check(r.estado === 200 && r.json.nuevo === false, 'cuenta antigua: la reclama con su nombre y crea contraseña');
  }
  r = await adm.req('GET', '/api/admin/resumen');
  check(r.json.registrados === 3, 'resumen cuenta los registros');

  console.log('\nSeguridad');
  r = await ana.req('POST', '/api/login', { telefono: '8711234567', clave: CLAVE_ANA }, { headers: { Origin: 'https://sitio-malicioso.example' } });
  check(r.estado === 403, 'rechaza peticiones con Origin de otro sitio');
  r = await ana.req('POST', '/api/escanear', 'token=abc', { headers: { 'Content-Type': 'text/plain' } });
  check(r.estado === 415, 'rechaza cuerpos que no son JSON (formularios cruzados)');
  check((await crudo('/../server.js')) !== 200 && (await crudo('/%2e%2e/server.js')) !== 200, 'no permite salir de la carpeta pública');
  r = await ana.req('GET', '/data/pasaporte.db');
  check(r.estado === 404, 'la base de datos no se puede descargar');
  r = await new Cliente().req('GET', '/api/admin/exportar.csv');
  check(r.estado === 401, 'CSV protegido');
  let bloqueado = false;
  const fuerza = new Cliente();
  for (let i = 0; i < 12; i++) { const x = await fuerza.req('POST', '/api/admin/entrar', { clave: 'mala' + i }); if (x.estado === 429) bloqueado = true; }
  check(bloqueado, 'limita intentos de contraseña del admin');
  const victima = new Cliente();
  let bloqTel = false;
  for (let i = 0; i < 12; i++) { const x = await victima.req('POST', '/api/login', { telefono: '8711234567', clave: 'adivinando' + i }); if (x.estado === 429) bloqTel = true; }
  check(bloqTel, 'limita intentos de adivinar la contraseña de un teléfono');

  console.log('\nPersistencia');
  await detener();
  await iniciar();
  const tras = new Cliente();
  await tras.req('POST', '/api/login', { telefono: '8711234567', clave: 'NuevaClave-9' });
  r = await tras.req('GET', '/api/yo');
  check(r.json && r.json.cuenta === 25, 'tras reiniciar el servidor, el progreso sigue guardado');
  r = await ana.req('GET', '/api/yo');
  check(r.estado === 200, 'la sesión sigue válida tras reiniciar');
  const adm2 = new Cliente(); await adm2.req('POST', '/api/admin/entrar', { clave: CLAVE });
  r = await adm2.req('GET', '/api/admin/puestos');
  check(JSON.stringify(r.json.puestos.map((p) => p.url)) === fs.readFileSync(path.join(DATA, 'puestos.json'), 'utf8'), 'los QR no cambian al reiniciar');

  await detener();
  fs.rmSync(DATA.replace(/\/$/, ''), { recursive: true, force: true });
  console.log(`\n${ok} correctas, ${fallos} con fallo`);
  process.exit(fallos ? 1 : 0);
})().catch(async (e) => { console.error(e); try { await detener(); } catch (_) { /* ya detenido */ } process.exit(1); });
