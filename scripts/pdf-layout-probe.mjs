/** Run in the real extension reader in both browsers, with a local File and
 * no configured translation service. Leave pdf.js and its worker untouched. */
export async function inspectLayout(data) {
  const api = globalThis.browser || chrome;
  const settings = {
    activeProviderId:'offline',
    providers:[{ id:'offline', name:'Offline', type:'custom-http', enabled:false, baseUrl:'' }],
    pdfViewer:{ skipHeadersFooters:true },
  };
  const saved = await api.runtime.sendMessage({type:'save-settings',settings});
  if (!saved?.ok || saved.settings?.providers[0]?.enabled !== false) throw Error('Offline configuration failed');
  const transfer = new DataTransfer();
  transfer.items.add(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'layout.pdf', {type:'application/pdf'}));
  const input = document.querySelector('#local-file');
  input.files = transfer.files;
  input.dispatchEvent(new Event('change'));
  const end = Date.now()+12000;
  const results = [];
  for (let n=1; n<=9; n++) {
    if (n>1) {
      document.querySelector('#page-number').value = String(n);
      document.querySelector('#page-jump').requestSubmit();
    }
    const selector = `[data-page="${n}"]`;
    while (!document.querySelector(`${selector} .src,${selector} .scanned-hint`)) {
      const error = document.querySelector('#fatal')?.textContent || document.querySelector('.page-error')?.textContent;
      if (error || Date.now() >= end) throw Error(`Page ${n}: ${error || 'no text or scan indicator'}`);
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const section = document.querySelector(selector);
    const text = [...section.querySelectorAll('.src')].map(el => el.textContent);
    const scanned = !!section.querySelector('.scanned-hint');
    const expected = n<=3 ? ['Applications are closed.', '123'] :
      n===4 ? ['你好世界'] : n===5 ? [] : ['First line.', 'Second line.'];
    if (scanned !== (n===5) || JSON.stringify(text) !== JSON.stringify(expected)) {
      throw Error(`Page ${n}: scanned=${scanned}, text=${JSON.stringify(text)}`);
    }
    const boxes = [...section.querySelectorAll('.source-hit')].map(el => {
      const [w,h] = n===7 || n===9 ? [792,612] : [612,792];
      return ['left','top','width','height'].map((key,i) =>
        Math.round(parseFloat(el.style[key]) * (i%2 ? h : w) / 100));
    });
    if (boxes.length !== text.length || n>=6 && boxes.some(([x,y,w,h],i) =>
      x!==76 || y!==500+i*20 || !(w>40 && w<80) || h!==15)) {
      throw Error(`Page ${n}: wrong source links ${JSON.stringify(boxes)}`);
    }
    results.push({text,scanned,boxes});
  }
  return {central:results.slice(0,3).map(p=>p.text), cjk:results[3].text, scan:results[4].scanned,
    rotations:results.slice(5).map(p=>p.boxes)};
}
