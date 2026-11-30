// Capa de datos: IndexedDB con índices para búsqueda predictiva en milisegundos.
const DB_NAME = 'controlAcceso';
const DB_VERSION = 2;
const SEED_SIZE = 5000; // base de datos precargada de invitados

const norm = s => s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().trim();

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      // si viene de una versión anterior, se borra todo para volver a cargar los invitados
      for (const name of [...db.objectStoreNames]) db.deleteObjectStore(name);
      // folio = clave primaria (string con ceros, permite búsqueda por prefijo)
      const guests = db.createObjectStore('guests', { keyPath: 'folio' });
      // multiEntry: cada palabra del nombre es una entrada del índice -> buscar por nombre o apellido
      guests.createIndex('tokens', 'tokens', { multiEntry: true });
      guests.createIndex('estado', 'estado');
      const log = db.createObjectStore('accesos', { keyPath: 'id', autoIncrement: true });
      log.createIndex('ts', 'ts');
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const tx = (db, stores, mode = 'readonly') => db.transaction(stores, mode);
const done = t => new Promise((res, rej) => { t.oncomplete = res; t.onerror = t.onabort = () => rej(t.error); });
const reqP = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });

// --- Semilla de invitados (generada determinísticamente) ---
const NOMBRES = ['Ana','Luis','María','José','Carmen','Jorge','Lucía','Miguel','Sofía','Diego','Valeria','Andrés','Fernanda','Ricardo','Daniela','Héctor','Paola','Raúl','Gabriela','Óscar','Mariana','Iván','Ximena','Emilio','Renata','Tomás','Camila','Arturo','Regina','Víctor'];
const APELLIDOS = ['García','Hernández','López','Martínez','González','Pérez','Rodríguez','Sánchez','Ramírez','Cruz','Flores','Gómez','Morales','Vázquez','Jiménez','Reyes','Díaz','Torres','Gutiérrez','Ruiz','Mendoza','Aguilar','Ortiz','Castillo','Romero','Núñez','Chávez','Ríos','Barajas','Salazar'];
const TIPOS = ['General','VIP','Staff','Prensa'];

function makeGuest(i) {
  // Hay 30 x 30 x 30 = 27000 combinaciones posibles. Multiplicar por un primo (7919)
  // las "revuelve" sin repetir, así cada folio tiene un nombre completo distinto.
  const TOTAL = NOMBRES.length * APELLIDOS.length * APELLIDOS.length;
  const k = (i * 7919) % TOTAL;
  const n = NOMBRES[k % NOMBRES.length];
  const a1 = APELLIDOS[Math.floor(k / NOMBRES.length) % APELLIDOS.length];
  const a2 = APELLIDOS[Math.floor(k / (NOMBRES.length * APELLIDOS.length))];
  const nombre = `${n} ${a1} ${a2}`;
  return {
    folio: String(i + 1).padStart(5, '0'),
    nombre,
    tokens: norm(nombre).split(/\s+/),
    tipo: TIPOS[i % 13 === 0 ? 1 : i % 29 === 0 ? 2 : i % 31 === 0 ? 3 : 0],
    estado: 'pendiente',
    ingreso: null,
  };
}

async function seedIfEmpty(db) {
  const count = await reqP(tx(db, 'guests').objectStore('guests').count());
  if (count > 0) return count;
  const t = tx(db, 'guests', 'readwrite');
  const st = t.objectStore('guests');
  for (let i = 0; i < SEED_SIZE; i++) st.put(makeGuest(i));
  await done(t);
  return SEED_SIZE;
}

// --- Búsqueda indexada as-you-type ---
// Folio: rango por prefijo sobre la clave primaria. Nombre: rango por prefijo sobre el índice multiEntry.
function search(db, query, limit = 20) {
  const q = norm(query);
  return new Promise((resolve, reject) => {
    if (!q) return resolve([]);
    const store = tx(db, 'guests').objectStore('guests');
    const results = [];
    const seen = new Set();
    let source, range, filter = () => true;

    if (/^\d+$/.test(q)) {
      source = store;
      range = IDBKeyRange.bound(q, q + '￿');
      // permitir "1024" o "01024": si el usuario no escribe ceros, primero el folio exacto con padding
      // (las peticiones de una transacción se resuelven en orden, así que llega antes que el cursor)
      if (q.length < 5) {
        const exact = q.padStart(5, '0');
        reqP(store.get(exact)).then(g => { if (g) { results.push(g); seen.add(g.folio); } });
      }
    } else {
      const words = q.split(/\s+/);
      const first = words.shift();
      source = store.index('tokens');
      range = IDBKeyRange.bound(first, first + '￿');
      // las demás palabras filtran en memoria (todas deben coincidir como prefijo de algún token)
      filter = g => words.every(w => g.tokens.some(t => t.startsWith(w)));
    }

    const cur = source.openCursor(range);
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c || results.length >= limit) return resolve(results);
      const g = c.value;
      if (!seen.has(g.folio) && filter(g)) { seen.add(g.folio); results.push(g); }
      c.continue();
    };
    cur.onerror = () => reject(cur.error);
  });
}

// --- Validación de acceso (atómica) ---
// Lee y escribe dentro de la MISMA transacción readwrite: si dos terminales/pestañas
// validan al mismo folio, IndexedDB serializa las transacciones y solo una gana.
async function checkIn(db, folio) {
  const t = tx(db, ['guests', 'accesos'], 'readwrite');
  const gs = t.objectStore('guests');
  const ls = t.objectStore('accesos');
  const g = await reqP(gs.get(folio));
  let result;
  const ts = Date.now();
  if (!g) {
    result = { code: 'NOT_FOUND', folio };
  } else if (g.estado === 'ingreso') {
    result = { code: 'ALREADY', guest: g };
  } else {
    g.estado = 'ingreso';
    g.ingreso = ts;
    gs.put(g);
    result = { code: 'OK', guest: g };
  }
  ls.add({ ts, folio, nombre: g ? g.nombre : '—', resultado: result.code, online: navigator.onLine });
  await done(t);
  return result;
}

async function stats(db) {
  const st = tx(db, 'guests').objectStore('guests');
  const [total, dentro] = await Promise.all([
    reqP(st.count()),
    reqP(st.index('estado').count('ingreso')),
  ]);
  return { total, dentro, pendientes: total - dentro };
}

function recentLog(db, limit = 15) {
  return new Promise((resolve, reject) => {
    const out = [];
    const cur = tx(db, 'accesos').objectStore('accesos').index('ts').openCursor(null, 'prev');
    cur.onsuccess = () => {
      const c = cur.result;
      if (!c || out.length >= limit) return resolve(out);
      out.push(c.value); c.continue();
    };
    cur.onerror = () => reject(cur.error);
  });
}

const allLog = db => reqP(tx(db, 'accesos').objectStore('accesos').getAll());

async function resetEvent(db) {
  const t = tx(db, ['guests', 'accesos'], 'readwrite');
  t.objectStore('guests').clear();
  t.objectStore('accesos').clear();
  await done(t);
  return seedIfEmpty(db);
}
