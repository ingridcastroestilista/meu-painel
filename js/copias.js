// Cópias de segurança automáticas: uma por dia, neste aparelho (últimos 14 dias) e na nuvem (últimos 30 dias).
// A cópia do dia é atualizada ao abrir o app, ao sair dele (no máximo a cada 30 min) e no botão "Salvar".
// Assim a cópia de cada dia guarda como as coisas estavam no fim daquele dia.
// Ficam separadas da sincronização: se algo sumir, dá para voltar para um dia anterior (Ajustes).
import * as N from './nuvem.js';

const DIAS_AQUI = 14;
const DIAS_NUVEM = 30;
const CH_APARELHO = 'meu-painel:aparelho';

// ---------- Nome deste aparelho (pasta na nuvem) ----------
export function aparelho() {
  try {
    const a = JSON.parse(localStorage.getItem(CH_APARELHO) || 'null');
    if (a && a.pasta) return a;
  } catch { /* cria de novo */ }
  const ua = navigator.userAgent;
  const nome = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad' : /Android/.test(ua) ? 'Android' : /Mac/.test(ua) ? 'Mac' : 'Computador';
  const a = { nome, pasta: `${nome}-${Math.random().toString(36).slice(2, 8)}` };
  try { localStorage.setItem(CH_APARELHO, JSON.stringify(a)); } catch { /* segue */ }
  return a;
}
export const nomeDaPasta = (pasta) => String(pasta).replace(/-[a-z0-9]+$/, '');

// ---------- Banco das cópias deste aparelho ----------
function abrir() {
  return new Promise((ok, erro) => {
    const r = indexedDB.open('meu-painel-copias', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('dias');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => erro(r.error);
  });
}
async function usar(modo, fn) {
  const db = await abrir();
  return new Promise((ok, erro) => {
    const tx = db.transaction('dias', modo);
    const req = fn(tx.objectStore('dias'));
    tx.oncomplete = () => { db.close(); ok(req && req.result); };
    tx.onerror = () => { db.close(); erro(tx.error); };
    tx.onabort = () => { db.close(); erro(tx.error); };
  });
}
const lerAqui = (chave) => usar('readonly', (st) => st.get(chave));
const gravarAqui = (chave, valor) => usar('readwrite', (st) => st.put(valor, chave));
const chavesAqui = () => usar('readonly', (st) => st.getAllKeys());
const apagarAqui = (chave) => usar('readwrite', (st) => st.delete(chave));

// ---------- Datas ----------
const diaDe = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
function diasAtras(n) { const d = new Date(); d.setDate(d.getDate() - n); return diaDe(d); }

// ---------- Compactar (as capas ocupam muito) ----------
async function compactar(texto) {
  if (typeof CompressionStream === 'undefined') return { blob: new Blob([texto], { type: 'application/json' }), ext: 'json', tipo: 'application/json' };
  const s = new Blob([texto]).stream().pipeThrough(new CompressionStream('gzip'));
  return { blob: await new Response(s).blob(), ext: 'json.gz', tipo: 'application/gzip' };
}
async function descompactar(blob, arquivo) {
  if (!arquivo.endsWith('.gz')) return JSON.parse(await blob.text());
  const s = blob.stream().pipeThrough(new DecompressionStream('gzip'));
  return JSON.parse(await new Response(s).text());
}

// ---------- Guardar a cópia do dia ----------
let ultimoAqui = '';   // o que já está na cópia de hoje deste aparelho
let ultimoNuvem = '';  // o que já foi para a nuvem hoje
let ultimaVez = 0;
let enviando = Promise.resolve();
// dados: o estado do app. forcar: no botão Salvar (ignora o intervalo de 30 min).
export async function guardarCopiaDoDia(dados, { forcar = false } = {}) {
  const texto = JSON.stringify(dados);
  if (!forcar && Date.now() - ultimaVez < 30 * 60 * 1000) return { aqui: true, nuvem: null };
  const dia = diaDe();
  let aqui = texto === ultimoAqui;
  if (!aqui) {
    try { await gravarAqui(dia, { dia, salvoEm: new Date().toISOString(), dados: JSON.parse(texto) }); aqui = true; ultimoAqui = texto; } catch { aqui = false; }
  }
  let nuvem = null;
  if (N.configurada() && N.conectada()) {
    if (texto === ultimoNuvem) nuvem = true;
    else {
      enviando = enviando.then(async () => {
        try {
          const { blob, ext, tipo } = await compactar(texto);
          await N.enviarCopia(`${aparelho().pasta}/${dia}.${ext}`, blob, tipo);
          return true;
        } catch { return false; }
      });
      nuvem = await enviando;
      if (nuvem) ultimoNuvem = texto;
    }
  }
  if (aqui && nuvem !== false) ultimaVez = Date.now();
  return { aqui, nuvem };
}

// Ao abrir: guarda a cópia de hoje (se ainda não tem) e apaga as velhas. Não atrasa a abertura.
export async function aoAbrir(dados) {
  const dia = diaDe();
  try {
    const ja = await lerAqui(dia);
    if (ja) ultimoAqui = JSON.stringify(ja.dados);
    else await gravarAqui(dia, { dia, salvoEm: new Date().toISOString(), dados });
    const limite = diasAtras(DIAS_AQUI);
    for (const k of await chavesAqui()) if (/^\d{4}-\d{2}-\d{2}$/.test(k) && k < limite) await apagarAqui(k);
  } catch { /* sem banco: segue só com a nuvem */ }
}
// Depois da primeira sincronização do dia: manda a cópia de hoje para a nuvem e apaga as de mais de 30 dias.
export async function arrumarNuvem(dados) {
  if (!N.configurada() || !N.conectada()) return;
  await guardarCopiaDoDia(dados, { forcar: true });
  try {
    const limite = diasAtras(DIAS_NUVEM);
    const velhas = (await N.listarCopias()).filter((c) => /^(\d{4}-\d{2}-\d{2})/.test(c.arquivo) && c.arquivo.slice(0, 10) < limite).map((c) => c.caminho);
    await N.apagarCopias(velhas);
  } catch { /* tenta outro dia */ }
}

// ---------- Listar e voltar ----------
// [{ id, dia, aparelho, salvoEm, onde: 'aqui' | 'nuvem', caminho? }], do mais novo para o mais velho.
export async function listar() {
  const minha = aparelho();
  const lista = [];
  try {
    for (const k of await chavesAqui()) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(k) && k !== 'antes-de-voltar') continue;
      const c = await lerAqui(k);
      if (c) lista.push({ id: `aqui:${k}`, dia: c.dia, aparelho: minha.nome, salvoEm: c.salvoEm, onde: 'aqui', antes: k === 'antes-de-voltar' });
    }
  } catch { /* segue */ }
  try {
    (await N.listarCopias()).forEach((c) => {
      if (c.aparelho === minha.pasta) return; // as deste aparelho já estão na lista (cópia daqui)
      lista.push({ id: `nuvem:${c.caminho}`, dia: c.arquivo.slice(0, 10), aparelho: nomeDaPasta(c.aparelho), salvoEm: c.atualizado, onde: 'nuvem', caminho: c.caminho, arquivo: c.arquivo });
    });
  } catch { /* sem internet: só as daqui */ }
  return lista.sort((a, b) => (b.antes - a.antes) || b.dia.localeCompare(a.dia) || String(b.salvoEm).localeCompare(String(a.salvoEm)));
}
export async function abrirCopia(id) {
  if (id.startsWith('aqui:')) { const c = await lerAqui(id.slice(5)); return c && c.dados; }
  const caminho = id.slice(6);
  return descompactar(await N.baixarCopia(caminho), caminho);
}
// Guarda como estava antes de voltar (para desfazer a volta).
export async function guardarAntesDeVoltar(dados) {
  await gravarAqui('antes-de-voltar', { dia: diaDe(), salvoEm: new Date().toISOString(), dados });
}
