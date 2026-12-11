import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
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
  const fetchImpl = async () => new Response(
    '<html><head><title>Example Research</title><meta name="description" content="A useful page"></head>' +
    '<body><nav>Ignore navigation</nav><main><h1>Research topic</h1><p>This is useful information.</p>' +
    '<p><a href="/source">Source link</a></p><script>window.pwned = true</script></main><footer>Ignore footer</footer></body></html>',
    { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }
  );
  const page = await readPublicWeb('https://93.184.216.34/article', { fetchImpl });
    assert.equal(page.title, 'Example Research');
    assert.equal(page.description, 'A useful page');
    assert.match(page.content, /Research topic/);
    assert.match(page.content, /This is useful information/);
    assert.doesNotMatch(page.content, /Ignore navigation|Ignore footer|window.pwned/);
    assert.deepEqual(page.links, [{ text: 'Source link', url: 'https://93.184.216.34/source' }]);
  assert.match(page.note, /untrusted data/);
});

test('web reader safely replaces malformed numeric HTML entities', async () => {
  const fetchImpl = async () => new Response(
    '<html><body><main><p>Safe &#999999999; and &#xD800; text.</p></main></body></html>',
    { status: 200, headers: { 'content-type': 'text/html' } }
  );
  const page = await readPublicWeb('https://93.184.216.34/entities', { fetchImpl });
  assert.match(page.content, /Safe � and � text/);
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
  const webFetchImpl = async () => new Response(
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
  const executor = new ToolExecutor({ storage, webFetchImpl });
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
});

test('web transport connects only to the public DNS address validated before the request', async () => {
  let connectedAddress = null;
  const html = '<html><body><main><h1>Pinned response</h1><p>Validated destination.</p></main></body></html>';
  const requestImpl = (options, onResponse) => {
    const request = new EventEmitter();
    request.setTimeout = () => request;
    request.destroy = error => { if (error) request.emit('error', error); };
    request.end = () => {
      options.lookup('rebinding.example', { all: false }, (error, address, family) => {
        if (error) {
          request.emit('error', error);
          return;
        }
        connectedAddress = address;
        assert.equal(family, 4);
        const response = Readable.from([Buffer.from(html)]);
        response.statusCode = 200;
        response.headers = { 'content-type': 'text/html' };
        onResponse(response);
      });
    };
    return request;
  };
  const page = await readPublicWeb('https://rebinding.example/article', {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    requestImpl,
  });
  assert.equal(connectedAddress, '93.184.216.34');
  assert.match(page.content, /Validated destination/);
});

test('web reader rejects private DNS answers and IPv4-mapped private IPv6 before connecting', async () => {
  let requests = 0;
  const requestImpl = () => { requests += 1; throw new Error('must not connect'); };
  await assert.rejects(
    readPublicWeb('https://rebinding.example/', {
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      requestImpl,
    }),
    /private or loopback/,
  );
  await assert.rejects(readPublicWeb('http://[::ffff:7f00:1]/'), /Private or loopback/);
  await assert.rejects(readPublicWeb('http://[fd00::1]/'), /Private or loopback/);
  assert.equal(requests, 0);
});

test('web DNS lookup respects cancellation before opening a network connection', async () => {
  const controller = new AbortController();
  let requests = 0;
  const pending = readPublicWeb('https://slow-dns.example/', {
    signal: controller.signal,
    dnsLookup: () => new Promise(resolve => setTimeout(() =>
      resolve([{ address: '93.184.216.34', family: 4 }]), 100)),
    requestImpl: () => { requests += 1; throw new Error('must not connect'); },
  });
  setTimeout(() => controller.abort(new Error('owner cancelled DNS lookup')), 5);
  await assert.rejects(pending, /owner cancelled DNS lookup/);
  assert.equal(requests, 0);
});

test('web reader cancels an oversized response stream instead of leaving it draining', async () => {
  let cancelled = false;
  const fetchImpl = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1));
    },
    cancel() {
      cancelled = true;
    },
  }), { status: 200, headers: { 'content-type': 'text/plain' } });
  await assert.rejects(
    readPublicWeb('https://93.184.216.34/oversized', { fetchImpl }),
    /2 MiB safety limit/,
  );
  assert.equal(cancelled, true);
});
