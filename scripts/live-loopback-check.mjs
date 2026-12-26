/** Exercise the live scripts' Options, text and vision paths without stored credentials. */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { runLiveCheck } from './live-settings.mjs';

const png = await readFile(new URL('./fixtures/hello-world.png', import.meta.url));
const requests = [];
let translation = '合成翻译';
const server = createServer(async (req, res) => {
  if (req.method !== 'POST' || !req.url.endsWith('/v1/chat/completions')) return res.writeHead(404).end();
  let body = '';
  for await (const chunk of req) body += chunk;
  const { model, messages } = JSON.parse(body);
  const prompt = messages.at(-1).content;
  const image = Array.isArray(prompt) && prompt.find(entry => entry.type === 'image_url');
  requests.push({ model, url: req.url, image: image ? image.image_url.url === `data:image/png;base64,${png.toString('base64')}` : null });
  const content = image ? JSON.stringify([{ text: 'HELLO WORLD', translation: '你好世界' }]) : translation;
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { content } }] }));
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
try {
  for (const name of ['load-edge-ollama', 'ollama-live-check', 'minimax-live-check']) {
    const baseUrl = `http://127.0.0.1:${server.address().port}/${name}/v1`;
    const model = 'synthetic-' + name;
    const result = await runLiveCheck(name, { model, baseUrl, key: 'fixture' });
    const vision = name === 'minimax-live-check';
    assert.equal(result.summary.visionSupported, vision);
    assert.equal(result.text, '合成翻译');
    assert.deepEqual(result.segments, vision ? [{ text: 'HELLO WORLD', translation: '你好世界' }] : []);
    const url = `/${name}/v1/chat/completions`;
    assert.deepEqual(requests.splice(0), [{ model, url, image: null }, ...(vision ? [{ model, url, image: true }] : [])]);
    console.log(name, 'Options 保存与回读，端点、模型、译文及视觉能力通过', vision ? `PNG ${png.length} 字节一致` : '');
  }
  // Escaped tags survive the provider's normal cleanup and reach the real DOM.
  for (const [name, residue] of [
    ['ollama-live-check', '合成翻译&lt;/think&gt;'],
    ['minimax-live-check', '合成翻译&amp;lt;think&amp;gt;草稿'],
  ]) {
    translation = residue;
    const baseUrl = `http://127.0.0.1:${server.address().port}/${name}/v1`;
    const model = 'synthetic-' + name;
    await assert.rejects(runLiveCheck(name, { model, baseUrl, key: 'fixture' }), /Invalid live translation/);
    assert.deepEqual(requests.splice(0), [{ model, url: `/${name}/v1/chat/completions`, image: null }]);
    console.log(name, '已拒绝含转义标签的中文译文');
  }
} finally {
  server.close();
  server.closeAllConnections();
}
