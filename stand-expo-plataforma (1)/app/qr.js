'use strict';
// Generador de códigos QR sin dependencias (modo byte, corrección M, versiones 1-10).
// Suficiente para URLs de hasta 213 caracteres.

// versión -> [codewords de corrección por bloque, [[cantidad de bloques, codewords de datos por bloque], ...]]
const BLOQUES_M = {
  1: [10, [[1, 16]]],
  2: [16, [[1, 28]]],
  3: [26, [[1, 44]]],
  4: [18, [[2, 32]]],
  5: [24, [[2, 43]]],
  6: [16, [[4, 27]]],
  7: [18, [[4, 31]]],
  8: [22, [[2, 38], [2, 39]]],
  9: [22, [[3, 36], [2, 37]]],
  10: [26, [[4, 43], [1, 44]]],
};
const ALINEACION = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };

// ---- Campo de Galois GF(256) ----
const EXP = new Array(512);
const LOG = new Array(256);
(function () {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    EXP[i] = x;
    LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
})();
const mul = (a, b) => (a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]]);

function generadorRS(grado) {
  let poly = [1];
  for (let i = 0; i < grado; i++) {
    const sig = new Array(poly.length + 1).fill(0);
    for (let j = 0; j < poly.length; j++) {
      sig[j] ^= poly[j];
      sig[j + 1] ^= mul(poly[j], EXP[i]);
    }
    poly = sig;
  }
  return poly; // coeficientes de mayor a menor grado, el primero es 1
}

function resto(datos, grado) {
  const gen = generadorRS(grado);
  const res = new Array(grado).fill(0);
  for (const d of datos) {
    const factor = d ^ res.shift();
    res.push(0);
    for (let i = 0; i < grado; i++) res[i] ^= mul(gen[i + 1], factor);
  }
  return res;
}

function capacidad(v) {
  const [, grupos] = BLOQUES_M[v];
  const cw = grupos.reduce((s, [n, d]) => s + n * d, 0);
  const lenBits = v >= 10 ? 16 : 8;
  return Math.floor((cw * 8 - 4 - lenBits) / 8);
}

function bchFormato(datos) {
  let r = datos << 10;
  for (let i = 14; i >= 10; i--) if ((r >> i) & 1) r ^= 0x537 << (i - 10);
  return ((datos << 10) | r) ^ 0x5412;
}
function bchVersion(v) {
  let r = v << 12;
  for (let i = 17; i >= 12; i--) if ((r >> i) & 1) r ^= 0x1f25 << (i - 12);
  return (v << 12) | r;
}

function crearMatriz(texto) {
  const bytes = Buffer.from(texto, 'utf8');
  let version = 0;
  for (let v = 1; v <= 10; v++) if (bytes.length <= capacidad(v)) { version = v; break; }
  if (!version) throw new Error('Texto demasiado largo para el generador de QR');

  const [eccPorBloque, grupos] = BLOQUES_M[version];
  const totalDatos = grupos.reduce((s, [n, d]) => s + n * d, 0);

  // --- bits de datos ---
  const bits = [];
  const poner = (valor, n) => { for (let i = n - 1; i >= 0; i--) bits.push((valor >> i) & 1); };
  poner(0b0100, 4);
  poner(bytes.length, version >= 10 ? 16 : 8);
  for (const b of bytes) poner(b, 8);
  const maxBits = totalDatos * 8;
  poner(0, Math.min(4, maxBits - bits.length));
  while (bits.length % 8) bits.push(0);
  const cw = [];
  for (let i = 0; i < bits.length; i += 8) cw.push(parseInt(bits.slice(i, i + 8).join(''), 2));
  for (let pad = 0xec; cw.length < totalDatos; pad ^= 0xec ^ 0x11) cw.push(pad);

  // --- bloques + corrección de errores, entrelazados ---
  const bloques = [];
  let pos = 0;
  for (const [n, d] of grupos) {
    for (let i = 0; i < n; i++) {
      const datos = cw.slice(pos, pos + d);
      pos += d;
      bloques.push({ datos, ecc: resto(datos, eccPorBloque) });
    }
  }
  const final = [];
  const maxD = Math.max(...bloques.map((b) => b.datos.length));
  for (let i = 0; i < maxD; i++) for (const b of bloques) if (i < b.datos.length) final.push(b.datos[i]);
  for (let i = 0; i < eccPorBloque; i++) for (const b of bloques) final.push(b.ecc[i]);
  const bitsFinal = [];
  for (const c of final) for (let i = 7; i >= 0; i--) bitsFinal.push((c >> i) & 1);

  // --- matriz ---
  const N = version * 4 + 17;
  const m = Array.from({ length: N }, () => new Array(N).fill(false));
  const reservado = Array.from({ length: N }, () => new Array(N).fill(false));
  const set = (x, y, v) => { m[y][x] = v; reservado[y][x] = true; };

  const buscador = (cx, cy) => {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy;
      if (x < 0 || y < 0 || x >= N || y >= N) continue;
      const d = Math.max(Math.abs(dx), Math.abs(dy));
      set(x, y, d !== 2 && d !== 4);
    }
  };
  buscador(3, 3); buscador(N - 4, 3); buscador(3, N - 4);

  for (let i = 0; i < N; i++) { if (!reservado[6][i]) set(i, 6, i % 2 === 0); if (!reservado[i][6]) set(6, i, i % 2 === 0); }

  const al = ALINEACION[version];
  for (const cy of al) for (const cx of al) {
    if ((cx === 6 && cy === 6) || (cx === 6 && cy === al[al.length - 1]) || (cx === al[al.length - 1] && cy === 6)) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }

  // zonas reservadas de formato
  for (let i = 0; i < 9; i++) { if (!reservado[8][i]) set(i, 8, false); if (!reservado[i][8]) set(8, i, false); }
  for (let i = 0; i < 8; i++) { set(N - 1 - i, 8, false); set(8, N - 1 - i, false); }
  set(8, N - 8, true); // módulo oscuro

  if (version >= 7) {
    const v = bchVersion(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((v >> i) & 1) === 1;
      const a = Math.floor(i / 3), b = (i % 3) + N - 11;
      set(a, b, bit); set(b, a, bit);
    }
  }

  // --- colocar datos en zigzag ---
  const celdasDatos = [];
  let arriba = true;
  for (let x = N - 1; x > 0; x -= 2) {
    if (x === 6) x--;
    for (let k = 0; k < N; k++) {
      const y = arriba ? N - 1 - k : k;
      for (const xx of [x, x - 1]) if (!reservado[y][xx]) celdasDatos.push([xx, y]);
    }
    arriba = !arriba;
  }
  celdasDatos.forEach(([x, y], i) => { m[y][x] = (bitsFinal[i] || 0) === 1; });

  const mascaras = [
    (x, y) => (x + y) % 2 === 0,
    (x, y) => y % 2 === 0,
    (x, y) => x % 3 === 0,
    (x, y) => (x + y) % 3 === 0,
    (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
    (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
    (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
    (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
  ];

  const aplicar = (mask) => {
    const r = m.map((f) => f.slice());
    for (const [x, y] of celdasDatos) if (mascaras[mask](x, y)) r[y][x] = !r[y][x];
    // formato (nivel M = 00)
    const f = bchFormato((0b00 << 3) | mask);
    const bit = (i) => ((f >> i) & 1) === 1;
    for (let i = 0; i <= 5; i++) r[i][8] = bit(i);
    r[7][8] = bit(6); r[8][8] = bit(7); r[8][7] = bit(8);
    for (let i = 9; i < 15; i++) r[8][14 - i] = bit(i);
    for (let i = 0; i < 8; i++) r[8][N - 1 - i] = bit(i);
    for (let i = 8; i < 15; i++) r[N - 15 + i][8] = bit(i);
    r[N - 8][8] = true;
    return r;
  };

  const penalizacion = (r) => {
    let p = 0;
    for (let t = 0; t < 2; t++) {
      for (let a = 0; a < N; a++) {
        let corrida = 1;
        for (let b = 1; b < N; b++) {
          const c = t ? r[b][a] : r[a][b], prev = t ? r[b - 1][a] : r[a][b - 1];
          if (c === prev) { corrida++; if (corrida === 5) p += 3; else if (corrida > 5) p++; } else corrida = 1;
        }
      }
    }
    for (let y = 0; y < N - 1; y++) for (let x = 0; x < N - 1; x++) {
      const c = r[y][x];
      if (c === r[y][x + 1] && c === r[y + 1][x] && c === r[y + 1][x + 1]) p += 3;
    }
    const patron = [true, false, true, true, true, false, true, false, false, false, false];
    const inverso = patron.slice().reverse();
    for (let y = 0; y < N; y++) for (let x = 0; x <= N - 11; x++) {
      let h1 = true, h2 = true, v1 = true, v2 = true;
      for (let k = 0; k < 11; k++) {
        if (r[y][x + k] !== patron[k]) h1 = false;
        if (r[y][x + k] !== inverso[k]) h2 = false;
        if (r[x + k][y] !== patron[k]) v1 = false;
        if (r[x + k][y] !== inverso[k]) v2 = false;
      }
      p += 40 * (h1 + h2 + v1 + v2);
    }
    let oscuros = 0;
    for (const f of r) for (const c of f) if (c) oscuros++;
    p += Math.floor(Math.abs((oscuros * 100) / (N * N) - 50) / 5) * 10;
    return p;
  };

  let mejor = null, mejorP = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const r = aplicar(mask);
    const p = penalizacion(r);
    if (p < mejorP) { mejorP = p; mejor = r; }
  }
  return mejor;
}

function qrSvg(texto, { modulo = 10, margen = 4, oscuro = '#000', claro = '#fff' } = {}) {
  const m = crearMatriz(texto);
  const N = m.length;
  const tam = (N + margen * 2) * modulo;
  let d = '';
  for (let y = 0; y < N; y++) {
    let x = 0;
    while (x < N) {
      if (!m[y][x]) { x++; continue; }
      let x2 = x;
      while (x2 < N && m[y][x2]) x2++;
      d += `M${(x + margen) * modulo} ${(y + margen) * modulo}h${(x2 - x) * modulo}v${modulo}h${-(x2 - x) * modulo}z`;
      x = x2;
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${tam} ${tam}" width="${tam}" height="${tam}" shape-rendering="crispEdges"><rect width="${tam}" height="${tam}" fill="${claro}"/><path d="${d}" fill="${oscuro}"/></svg>`;
}

module.exports = { crearMatriz, qrSvg };
