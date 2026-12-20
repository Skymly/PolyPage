/** Only used by the explicit --check-packs browser checks. The extension
 * downloads and verifies the data; this probe never writes the Worker FS. */
export const optionalPacks = ['jpn', 'kor', 'fra', 'deu'];

export async function installPacks(api, langs) {
  await Promise.all(langs.map(async lang => {
    const result = await api.runtime.sendMessage({ type:'ocr-pack-download', lang });
    if (!result.ok) throw new Error(`${lang}: ${result.error}`);
  }));
}

// Executed in the extension after recognition. Ask this same Tesseract worker
// for the bytes Emscripten actually loaded, separate from the IDB cache.
export async function verifyWorkerPacks(worker, langs) {
  const packs = await new Promise((resolve, reject) => {
    const req = indexedDB.open('polypage-ocrpacks');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      const tx = db.transaction('packs');
      const records = tx.objectStore('packs').getAll();
      tx.oncomplete = () => { db.close(); resolve(records.result); };
      tx.onabort = () => { db.close(); reject(tx.error); };
    };
  });
  const sizes = {};
  for (const lang of langs) {
    const pack = packs.find(item => item.id === lang);
    if (!pack?.sha256 || !pack.bytes) throw Error('Pack missing from verified store: ' + lang);
    const data = await new Promise((resolve, reject) => {
      const jobId = 'check-' + lang;
      const receive = event => {
        const reply = event.data;
        if (reply.jobId !== jobId) return;
        event.stopImmediatePropagation();
        worker.removeEventListener('message', receive, true);
        if (reply.status === 'resolve') resolve(reply.data);
        else reject(Error('Cannot read traineddata from Worker: ' + lang));
      };
      worker.addEventListener('message', receive, true);
      worker.postMessage({ action:'FS', jobId, payload:{ method:'readFile', args:[`./${lang}.traineddata`] } });
    });
    const digest = await crypto.subtle.digest('SHA-256', data);
    const hex = Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,'0')).join('');
    if (data.byteLength !== pack.bytes || hex !== pack.sha256) throw Error('Worker pack mismatch: ' + lang);
    sizes[lang] = data.byteLength;
  }
  return sizes;
}
