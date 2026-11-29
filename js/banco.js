// Guarda grande do aparelho (IndexedDB): cabe muito mais que o localStorage (uns 5 MB, e no iPhone menos).
// Banco "meu-painel", gaveta "kv": "estado" (os dados do app) e "base" (usada pela sincronização).
function abrir() {
  return new Promise((ok, erro) => {
    const r = indexedDB.open('meu-painel', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => ok(r.result);
    r.onerror = () => erro(r.error);
  });
}
async function usar(modo, fn) {
  const db = await abrir();
  return new Promise((ok, erro) => {
    const tx = db.transaction('kv', modo);
    const req = fn(tx.objectStore('kv'));
    tx.oncomplete = () => { db.close(); ok(req && req.result); };
    tx.onerror = () => { db.close(); erro(tx.error); };
    tx.onabort = () => { db.close(); erro(tx.error); };
  });
}
export const ler = (chave) => usar('readonly', (st) => st.get(chave));
export const gravar = (chave, valor) => usar('readwrite', (st) => st.put(valor, chave));
export const apagar = (chave) => usar('readwrite', (st) => st.delete(chave));
