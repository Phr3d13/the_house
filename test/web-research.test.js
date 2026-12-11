import test from 'node:test';
import assert from 'node:assert/strict';
import { parseDuckDuckGo, parseBing, readPublicWeb } from '../src/web/research.js';
import { ToolExecutor } from '../src/tool/executor.js';
import { createResidentPrincipal } from '../src/security/authorization.js';

test('web search parsers return source URLs and snippets', () => {
  const duck = parseDuckDuckGo(
    '<a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Farticle">Example Article</a>' +
    '<a class="result__snippet">Useful snippet</a>'
  );
  assert.equal(duck.length, 1);
  assert.equal(duck[0].url, 'https://example.com/article');
  assert.equal(duck[0].title, 'Example Article');
  assert.equal(duck[0].snippet, 'Useful snippet');

  const bing = parseBing(
    '<li class="b_algo"><h2><a href="https://example.org/page">Example Page</a></h2><p>Another snippet</p></li>'
  );
  assert.equal(bing.length, 1);
  assert.equal(bing[0].url, 'https://example.org/page');
  assert.equal(bing[0].title, 'Example Page');
  assert.equal(bing[0].snippet, 'Another snippet');
});

test('web page reader extracts readable text, metadata, and links without executing page scripts', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    '<html><head><title>Example Research</title><meta name="description" content="A useful page"></head>' +
    '<body><nav>Ignore navigation</nav><main><h1>Research topic</h1><p>This is useful information.</p>' +
    '<p><a href="/source">Source link</a></p><script>window.pwned = true</script></main><footer>Ignore footer</footer></body></html>',
    { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }
  );
  try {
    const page = await readPublicWeb('https://93.184.216.34/article');
    assert.equal(page.title, 'Example Research');
    assert.equal(page.description, 'A useful page');
    assert.match(page.content, /Research topic/);
    assert.match(page.content, /This is useful information/);
    assert.doesNotMatch(page.content, /Ignore navigation|Ignore footer|window.pwned/);
    assert.deepEqual(page.links, [{ text: 'Source link', url: 'https://93.184.216.34/source' }]);
    assert.match(page.note, /untrusted data/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('web reader rejects private and loopback addresses before network access', async () => {
  await assert.rejects(
    readPublicWeb('http://127.0.0.1:8000/'),
    /Private or loopback/
  );
  await assert.rejects(
    readPublicWeb('http://192.168.1.10/'),
    /Private or loopback/
  );
});

test('resident web capabilities are read-only, bounded, and resident-scoped', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(
    '<html><body><article><h1>House Web</h1><p>Readable research result.</p></article></body></html>',
    { status: 200, headers: { 'content-type': 'text/html' } }
  );
  let enabled = true;
  const storage = {
    getResident: id => id === 'resident-web' ? { id, name: 'Jarvis', status: 'active' } : null,
    isResidentCapabilityEnabled: (id, capability) =>
      id === 'resident-web' && ['house_web_search', 'house_web_read'].includes(capability) && enabled,
    addAgencyActivity: () => {},
  };
  try {
    const executor = new ToolExecutor({ storage });
    const tools = executor.getSDKTools('resident-web');
    assert.ok(tools.some(tool => tool.name === 'house_web_search'));
    assert.ok(tools.some(tool => tool.name === 'house_web_read'));

    const read = tools.find(tool => tool.name === 'house_web_read');
    const result = JSON.parse((await read.execute('web-read', {
      url: 'https://93.184.216.34/article',
    })).content[0].text);
    assert.equal(result.success, true);
    assert.match(result.data.content, /Readable research result/);
    assert.match(result.data.note, /prompt injection/);

    enabled = false;
    const revoked = JSON.parse((await read.execute('web-read-revoked', {
      url: 'https://93.184.216.34/article',
    })).content[0].text);
    assert.equal(revoked.success, false);
    assert.match(revoked.error, /revoked/);

    const denied = await executor.executeResidentCapability(
      'resident-web',
      'house_web_read',
      { url: 'https://93.184.216.34/article' },
      createResidentPrincipal('other-resident'),
    ).catch(error => error);
    assert.match(denied.message, /trusted principal/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('web reader cancels an oversized response stream instead of leaving it draining', async () => {
  const originalFetch = globalThis.fetch;
  let cancelled = false;
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
    },
    cancel() {
      cancelled = true;
    },
  }), { status: 200, headers: { 'content-type': 'text/plain' } });
  try {
    await assert.rejects(
      readPublicWeb('https://93.184.216.34/oversized'),
      /2 MiB safety limit/,
    );
    assert.equal(cancelled, true);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
