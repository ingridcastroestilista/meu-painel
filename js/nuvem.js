// Sincronização com a nuvem (Supabase), para o Mac e o celular verem os mesmos dados.
// Os dados continuam guardados no aparelho (funciona sem internet); a nuvem é o ponto de encontro.
// Só a dona da conta lê e grava a própria linha (regra RLS no Supabase).
import { NUVEM } from './nuvem-config.js';
import { juntar, SEM } from './juntar.js';
import * as B from './banco.js';

const CH_SESSAO = 'meu-painel:sessao';
const CH_BASE = 'meu-painel:base';

export const configurada = () => !!(NUVEM.url && NUVEM.chave);

let sessao = null;
try { sessao = JSON.parse(localStorage.getItem(CH_SESSAO) || 'null'); } catch { sessao = null; }
const guardarSessao = (s) => { sessao = s; if (s) localStorage.setItem(CH_SESSAO, JSON.stringify(s)); else localStorage.removeItem(CH_SESSAO); };

export const conectada = () => !!sessao;
export const email = () => (sessao && sessao.email) || '';

// Situação, para mostrar na tela.
export const estado = { situacao: 'parada', ultima: '', erro: '' };

let ganchos = { pegar: () => null, aplicar: () => {}, mudou: () => {}, salvo: async () => true };
export function ligar(g) { ganchos = { ...ganchos, ...g }; }

async function pedir(caminho, { metodo = 'GET', corpo, token, extra = {} } = {}) {
  const h = { apikey: NUVEM.chave, 'Content-Type': 'application/json', ...extra };
  if (token) h.Authorization = `Bearer ${token}`;
  const res = await fetch(NUVEM.url.replace(/\/$/, '') + caminho, { method: metodo, headers: h, body: corpo === undefined ? undefined : JSON.stringify(corpo) });
  const texto = await res.text();
  let j = null;
  try { j = texto ? JSON.parse(texto) : null; } catch { j = null; }
  if (!res.ok) {
    const e = new Error((j && (j.msg || j.message || j.error_description || j.error)) || `Erro ${res.status}`);
    e.status = res.status;
    throw e;
  }
  return j;
}

function sessaoDe(r) {
  return { token: r.access_token, renovar: r.refresh_token, expira: Date.now() + (r.expires_in || 3600) * 1000, email: r.user && r.user.email, uid: r.user && r.user.id };
}

// Id da conta (pasta das imagens). Sessões antigas não guardavam: lê de dentro do token.
function uid() {
  if (sessao.uid) return sessao.uid;
  try { return JSON.parse(atob(sessao.token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub; } catch { return ''; }
}

export async function entrar(mail, senha) {
  const r = await pedir('/auth/v1/token?grant_type=password', { metodo: 'POST', corpo: { email: mail, password: senha } });
  guardarSessao(sessaoDe(r));
  await apagarBase(); // primeira vez neste aparelho com esta conta: junta sem apagar nada
  return sincronizar();
}

export async function sair() {
  const s = sessao;
  guardarSessao(null);
  apagarBase();
  estado.situacao = 'parada';
  ganchos.mudou();
  if (s) pedir('/auth/v1/logout', { metodo: 'POST', token: s.token }).catch(() => {});
}

async function token() {
  if (!sessao) throw new Error('Não conectada');
  if (Date.now() < sessao.expira - 60000) return sessao.token;
  try {
    const r = await pedir('/auth/v1/token?grant_type=refresh_token', { metodo: 'POST', corpo: { refresh_token: sessao.renovar } });
    guardarSessao({ ...sessaoDe(r), email: sessao.email, uid: (r.user && r.user.id) || sessao.uid });
    return sessao.token;
  } catch (e) {
    if (e.status === 400 || e.status === 401) { guardarSessao(null); throw new Error('Entre de novo na sua conta'); }
    throw e;
  }
}

// A "base" (como os dados estavam na última vez que este aparelho e a nuvem combinaram) fica no IndexedDB:
// o localStorage tem só uns 5 MB e, com as capas dos livros, a cópia não cabia mais. Sem base, o que era apagado voltava.
async function lerBase() {
  try {
    const b = await B.ler('base');
    if (b && b.dados) return b;
  } catch { /* sem IndexedDB: tenta o jeito antigo */ }
  try { const b = JSON.parse(localStorage.getItem(CH_BASE) || 'null'); return b && b.dados ? b : null; } catch { return null; }
}
async function gravarBase(dados, versao) {
  try { await B.gravar('base', { versao, dados }); localStorage.removeItem(CH_BASE); return; } catch { /* segue */ }
  try { localStorage.setItem(CH_BASE, JSON.stringify({ versao, dados })); } catch { localStorage.removeItem(CH_BASE); }
}
async function apagarBase() {
  localStorage.removeItem(CH_BASE);
  try { await B.apagar('base'); } catch { /* segue */ }
}

// Aparelho novo, sem nada anotado: fica com os dados da nuvem.
const vazio = (d) => !['tarefas', 'posts', 'aulas', 'livros', 'links', 'contas'].some((k) => (d[k] || []).length);
const igual = (a, b) => JSON.stringify(a) === JSON.stringify(b);

let rodando = false;
let deNovo = false;
export async function sincronizar() {
  if (!configurada() || !sessao) return;
  if (rodando) { deNovo = true; return; }
  rodando = true;
  estado.situacao = 'sincronizando';
  try {
    const tk = await token();
    // Economia de internet: primeiro pergunta só o número da versão da nuvem (poucos bytes).
    // Os dados inteiros (com as capas, uns 3 MB) só descem quando o outro aparelho mudou alguma coisa.
    const versoes = await pedir('/rest/v1/painel?select=versao', { token: tk });
    const vNuvem = versoes && versoes[0] ? versoes[0].versao : null;
    const local = ganchos.pegar();
    const fotoLocal = JSON.stringify(local);
    const base = await lerBase();
    // Grava na nuvem só se ela ainda estiver na versão v; devolve só o número da versão (não os dados).
    const gravarNuvem = async (dados, v) => {
      const r = await pedir(`/rest/v1/painel?versao=eq.${v}&select=versao`, {
        metodo: 'PATCH', token: tk, corpo: { dados, versao: v + 1, atualizado_em: new Date().toISOString() },
        extra: { Prefer: 'return=representation' },
      });
      return !!(r && r.length);
    };
    if (vNuvem === null) {
      await pedir('/rest/v1/painel', { metodo: 'POST', token: tk, corpo: { dados: local, versao: 1 }, extra: { Prefer: 'return=minimal' } });
      if (await ganchos.salvo()) await gravarBase(local, 1);
    } else if (base && base.versao === vNuvem) {
      // A nuvem não mudou desde a última vez: só manda o que mudou aqui (se mudou).
      if (fotoLocal !== JSON.stringify(base.dados)) {
        const foto = JSON.parse(fotoLocal); // foto fixa: se ela mexer durante o envio, a mudança vai na próxima vez
        const guardou = await ganchos.salvo();
        if (!(await gravarNuvem(foto, vNuvem))) { deNovo = true; return; } // o outro aparelho gravou antes: junta de novo
        if (guardou) await gravarBase(foto, vNuvem + 1);
      }
    } else {
      const linhas = await pedir('/rest/v1/painel?select=dados,versao', { token: tk });
      const nuvem = linhas && linhas[0];
      if (!nuvem) { deNovo = true; return; }
      let resultado;
      if (!base) {
        // Primeira vez neste aparelho: guarda como estava antes, por segurança.
        try { localStorage.setItem('meu-painel:antes-da-nuvem', JSON.stringify({ salvoEm: new Date().toISOString(), dados: local })); } catch { /* sem espaço: segue */ }
        resultado = vazio(local) ? nuvem.dados : juntar(SEM, local, nuvem.dados);
      }
      else if (base.versao === nuvem.versao) resultado = local;
      else resultado = juntar(base.dados, local, nuvem.dados);
      // Se ela mexeu em algo enquanto a internet respondia, começa de novo para não perder.
      if (JSON.stringify(ganchos.pegar()) !== fotoLocal) { deNovo = true; return; }
      if (!igual(resultado, local)) await ganchos.aplicar(resultado);
      const final = JSON.parse(JSON.stringify(ganchos.pegar()));
      // Só marca "combinado com a nuvem" se o aparelho guardou mesmo estes dados.
      // (Se não guardou e o app fechar, ao abrir a cópia velha não pode parecer mudança nova e apagar o que está na nuvem.)
      const guardou = await ganchos.salvo();
      if (!igual(final, nuvem.dados)) {
        if (!(await gravarNuvem(final, nuvem.versao))) { deNovo = true; return; }
        if (guardou) await gravarBase(final, nuvem.versao + 1);
      } else if (guardou) await gravarBase(final, nuvem.versao);
    }
    estado.situacao = 'ok';
    estado.ultima = new Date().toISOString();
    estado.erro = '';
  } catch (e) {
    estado.situacao = navigator.onLine === false || e instanceof TypeError ? 'sem-internet' : 'erro';
    estado.erro = e.message || String(e);
  } finally {
    rodando = false;
    ganchos.mudou();
    if (deNovo) { deNovo = false; setTimeout(sincronizar, 300); }
  }
}

// Depois de cada mudança, espera um pouquinho e manda para a nuvem.
let espera = null;
export function avisarMudanca() {
  if (!configurada() || !sessao) return;
  clearTimeout(espera);
  espera = setTimeout(sincronizar, 1500);
}

// Ao abrir, ao voltar para o app e de minuto em minuto (com o app na frente).
export function comecar() {
  if (!configurada()) return;
  sincronizar();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') sincronizar(); });
  window.addEventListener('online', sincronizar);
  setInterval(() => { if (document.visibilityState === 'visible') sincronizar(); }, 60000);
}

// ---------- Imagens dos posts ----------
// Ficam numa pasta só da dona (regra no Supabase). Cada aparelho guarda uma cópia para ver sem internet.
const base = () => NUVEM.url.replace(/\/$/, '') + '/storage/v1/object';
const CACHE_IMG = 'painel-imagens'; // não começa com "mp-": o sw.js não apaga ao atualizar
const vistas = new Map();

export async function enviarImagem(blob, id) {
  if (!configurada() || !sessao) throw new Error('Entre na sua conta (Ajustes) para guardar imagens.');
  const tk = await token();
  const caminho = `${uid()}/${id}.jpg`;
  const res = await fetch(`${base()}/imagens/${caminho}`, { method: 'POST', headers: { apikey: NUVEM.chave, Authorization: `Bearer ${tk}`, 'Content-Type': 'image/jpeg', 'x-upsert': 'true' }, body: blob });
  if (!res.ok) throw new Error(`Não consegui guardar a imagem (erro ${res.status}).`);
  try { (await caches.open(CACHE_IMG)).put(`/img/${caminho}`, new Response(blob, { headers: { 'Content-Type': 'image/jpeg' } })); } catch { /* sem cache: segue */ }
  vistas.set(caminho, URL.createObjectURL(blob));
  return caminho;
}

// Endereço para mostrar a imagem (da cópia do aparelho ou baixada da nuvem).
export async function verImagem(caminho) {
  if (vistas.has(caminho)) return vistas.get(caminho);
  let blob = null;
  try { const c = await (await caches.open(CACHE_IMG)).match(`/img/${caminho}`); if (c) blob = await c.blob(); } catch { /* segue */ }
  if (!blob) {
    if (!sessao) return '';
    const tk = await token();
    const res = await fetch(`${base()}/authenticated/imagens/${caminho}`, { headers: { apikey: NUVEM.chave, Authorization: `Bearer ${tk}` } });
    if (!res.ok) return '';
    blob = await res.blob();
    try { (await caches.open(CACHE_IMG)).put(`/img/${caminho}`, new Response(blob.slice(0, blob.size, 'image/jpeg'))); } catch { /* segue */ }
  }
  const url = URL.createObjectURL(blob);
  vistas.set(caminho, url);
  return url;
}

export async function apagarImagem(caminho) {
  vistas.delete(caminho);
  try { (await caches.open(CACHE_IMG)).delete(`/img/${caminho}`); } catch { /* segue */ }
  if (!sessao) return;
  const tk = await token();
  await fetch(`${base()}/imagens/${caminho}`, { method: 'DELETE', headers: { apikey: NUVEM.chave, Authorization: `Bearer ${tk}` } }).catch(() => {});
}

// ---------- Cópias de segurança diárias (espaço "copias", uma pasta por conta e por aparelho) ----------
// Ficam separadas da sincronização: nada do que a sincronização faz mexe nelas.
export const pastaConta = () => (sessao ? uid() : '');
export async function enviarCopia(caminho, blob, tipo) {
  const tk = await token();
  const res = await fetch(`${base()}/copias/${uid()}/${caminho}`, { method: 'POST', headers: { apikey: NUVEM.chave, Authorization: `Bearer ${tk}`, 'Content-Type': tipo, 'x-upsert': 'true' }, body: blob });
  if (!res.ok) throw new Error(`Não consegui guardar a cópia na nuvem (erro ${res.status}).`);
}
async function listar(prefixo) {
  const tk = await token();
  return (await pedir('/storage/v1/object/list/copias', { metodo: 'POST', token: tk, corpo: { prefix: prefixo, limit: 1000, offset: 0, sortBy: { column: 'name', order: 'desc' } } })) || [];
}
// Todas as cópias da conta: [{ caminho, aparelho, arquivo, atualizado }]
export async function listarCopias() {
  if (!configurada() || !sessao) return [];
  const raiz = `${uid()}/`;
  const pastas = (await listar(raiz)).filter((x) => !x.id).map((x) => x.name);
  const todas = [];
  for (const p of pastas) {
    (await listar(`${raiz}${p}/`)).filter((x) => x.id).forEach((x) => todas.push({ caminho: `${p}/${x.name}`, aparelho: p, arquivo: x.name, atualizado: x.updated_at || x.created_at }));
  }
  return todas;
}
export async function baixarCopia(caminho) {
  const tk = await token();
  const res = await fetch(`${base()}/authenticated/copias/${uid()}/${caminho}`, { headers: { apikey: NUVEM.chave, Authorization: `Bearer ${tk}` } });
  if (!res.ok) throw new Error(`Não consegui baixar a cópia (erro ${res.status}).`);
  return res.blob();
}
export async function apagarCopias(caminhos) {
  if (!caminhos.length) return;
  const tk = await token();
  await pedir('/storage/v1/object/copias', { metodo: 'DELETE', token: tk, corpo: { prefixes: caminhos.map((c) => `${uid()}/${c}`) } });
}
