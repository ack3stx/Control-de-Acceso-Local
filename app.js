// Lógica de UI: estados de pantalla, búsqueda predictiva y validación.
const $ = id => document.getElementById(id);
let db, results = [], active = 0, resetTimer;

const fmtTime = ts => new Date(ts).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Máquina de estados de la pantalla: idle | ok | err | warn
function setStatus(state, icon, title, detail) {
  const s = $('status');
  s.className = `status ${state}`;
  void s.offsetWidth; // reinicia la animación
  s.classList.add('flash');
  $('statusIcon').textContent = icon;
  $('statusTitle').textContent = title;
  $('statusDetail').textContent = detail;
  if (navigator.vibrate) navigator.vibrate(state === 'ok' ? 80 : [120, 60, 120]);
  clearTimeout(resetTimer);
  if (state !== 'idle') resetTimer = setTimeout(() => setStatus('idle', '', 'Listo para validar', 'Busca por nombre o folio'), 4000);
}

function renderResults() {
  $('count').textContent = results.length;
  $('results').innerHTML = results.map((g, i) => `
    <li class="${g.estado === 'ingreso' ? 'in' : 'out'} ${i === active ? 'active' : ''}">
      <div class="who">
        <div class="name">${esc(g.nombre)}</div>
        <div class="sub">Folio ${g.folio} · ${g.tipo} · ${g.estado === 'ingreso' ? 'Ingresó ' + fmtTime(g.ingreso) : 'Pendiente'}</div>
      </div>
      <button data-folio="${g.folio}" ${g.estado === 'ingreso' ? 'disabled' : ''}>${g.estado === 'ingreso' ? 'Ya ingresó' : 'Dar acceso'}</button>
    </li>`).join('');
}

let seq = 0;
async function runSearch() {
  const q = $('q').value;
  const my = ++seq;
  const t0 = performance.now();
  const r = await search(db, q);
  if (my !== seq) return; // descarta respuestas viejas (el usuario siguió escribiendo)
  $('timing').textContent = `${(performance.now() - t0).toFixed(1)} ms`;
  results = r; active = 0;
  renderResults();
}

async function validate(folio) {
  const r = await checkIn(db, folio);
  if (r.code === 'OK') setStatus('ok', '', 'ACCESO PERMITIDO', `${r.guest.nombre} · ${r.guest.tipo} · ${fmtTime(r.guest.ingreso)}`);
  else if (r.code === 'ALREADY') setStatus('err', '', 'YA INGRESÓ', `${r.guest.nombre} entró a las ${fmtTime(r.guest.ingreso)}`);
  else setStatus('err', '', 'FOLIO NO REGISTRADO', `El folio ${r.folio} no está en la lista`);
  $('q').value = ''; results = []; renderResults(); $('q').focus();
  refresh();
}

async function refresh() {
  const s = await stats(db);
  $('sTotal').textContent = s.total; $('sIn').textContent = s.dentro; $('sPend').textContent = s.pendientes;
  const log = await recentLog(db);
  $('log').innerHTML = log.map(l => `<li>${fmtTime(l.ts)} — <b>${esc(l.nombre)}</b> (${l.folio}) → ${l.resultado}${l.online ? '' : ' · offline'}</li>`).join('') || '<li>Sin registros</li>';
}

function updateNet() {
  const on = navigator.onLine;
  $('net').textContent = on ? 'En línea' : 'Sin conexión';
  $('net').className = `pill ${on ? 'on' : 'off'}`;
}

async function exportCSV() {
  const rows = await allLog(db);
  const csv = ['fecha,folio,nombre,resultado,online', ...rows.map(r =>
    [new Date(r.ts).toISOString(), r.folio, `"${r.nombre}"`, r.resultado, r.online].join(','))].join('\n');
  const url = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv' }));
  Object.assign(document.createElement('a'), { href: url, download: `accesos-${Date.now()}.csv` }).click();
  URL.revokeObjectURL(url);
}

// --- Eventos ---
$('q').addEventListener('input', runSearch);
$('q').addEventListener('keydown', e => {
  if (!results.length) return;
  if (e.key === 'ArrowDown') { active = Math.min(active + 1, results.length - 1); renderResults(); e.preventDefault(); }
  if (e.key === 'ArrowUp') { active = Math.max(active - 1, 0); renderResults(); e.preventDefault(); }
});
$('searchForm').addEventListener('submit', async e => {
  e.preventDefault();
  const q = $('q').value.trim();
  if (!q) return;
  // Enter: si hay resultados valida el seleccionado; si es un folio numérico sin coincidencia, valida igual (→ rojo)
  if (results.length) validate(results[active].folio);
  else if (/^\d+$/.test(q)) validate(q.padStart(5, '0'));
  else setStatus('warn', '', 'SIN COINCIDENCIAS', `No hay invitados que coincidan con "${q}"`);
});
$('results').addEventListener('click', e => {
  const b = e.target.closest('button[data-folio]');
  if (b) validate(b.dataset.folio);
});
$('exportBtn').addEventListener('click', exportCSV);
$('resetBtn').addEventListener('click', async () => {
  if (!confirm('¿Reiniciar el evento? Se borran todas las entradas registradas.')) return;
  await resetEvent(db); refresh(); setStatus('idle', '', 'Evento reiniciado', 'Base de invitados recargada');
});
window.addEventListener('online', updateNet);
window.addEventListener('offline', updateNet);

// Sincroniza entre pestañas/terminales abiertas en el mismo dispositivo
const bc = 'BroadcastChannel' in window ? new BroadcastChannel('acceso') : null;
if (bc) bc.onmessage = () => { refresh(); if ($('q').value) runSearch(); };
const _validate = validate;
validate = async f => { await _validate(f); bc && bc.postMessage('changed'); };

(async () => {
  updateNet();
  db = await openDB();
  await seedIfEmpty(db);
  refresh();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js');
})();
