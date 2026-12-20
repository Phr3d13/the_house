import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { parseDuckDuckGo, parseBing, parseKnowYourMemeFeed, parseKnowYourMemeSitemap, searchPublicWeb, readPublicWeb, lookupKnowYourMeme } from '../src/web/research.js';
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

test('Know Your Meme official RSS parser extracts safe entry URLs, summaries, and publication dates', () => {
  const xml = '<?xml version="1.0"?>' +
    '<rss version="2.0"><channel><title>Know Your Meme Entries</title>' +
    '<item><title>Example Meme</title>' +
    '<link>https://knowyourmeme.com/sensitive/memes/example-meme</link>' +
    '<pubDate>Mon, 14 Dec 2026 18:30:00 GMT</pubDate>' +
    '<description><![CDATA[<p>A public summary of the meme.</p>]]></description>' +
    '</item>' +
    '<item><title>External Link</title><link>https://example.com/not-kym</link>' +
    '<description>Must be rejected.</description></item></channel></rss>';
  const feed = parseKnowYourMemeFeed(xml);
  assert.equal(feed.title, 'Know Your Meme Entries');
  assert.equal(feed.items.length, 1);
  assert.equal(feed.items[0].title, 'Example Meme');
  assert.equal(feed.items[0].url, 'https://knowyourmeme.com/sensitive/memes/example-meme');
  assert.equal(feed.items[0].slug, 'example-meme');
  assert.equal(feed.items[0].page_type, 'meme_entry');
  assert.equal(feed.items[0].published_at, '2026-12-14T18:30:00.000Z');
  assert.equal(feed.items[0].snippet, 'A public summary of the meme.');
});

test('Know Your Meme recent sitemap parser extracts only safe KYM URLs and last-modified metadata', () => {
  const xml = '<?xml version="1.0"?><urlset>' +
    '<url><loc>https://knowyourmeme.com/sensitive/memes/recent-entry</loc>' +
    '<lastmod>2026-12-13T10:00:00+00:00</lastmod></url>' +
    '<url><loc>https://example.com/external-entry</loc><lastmod>2026-12-13</lastmod></url>' +
    '</urlset>';
  const sitemap = parseKnowYourMemeSitemap(xml);
  assert.equal(sitemap.items.length, 1);
  assert.equal(sitemap.items[0].slug, 'recent-entry');
  assert.equal(sitemap.items[0].page_type, 'meme_entry');
  assert.equal(sitemap.items[0].lastmod, '2026-12-13T10:00:00.000Z');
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
  let requestedSearchUrl = null;
  const webFetchImpl = async url => {
    if (String(url).includes('duckduckgo.com/html/')) {
      requestedSearchUrl = String(url);
      return new Response(
        '<a class="result__a" href="https://knowyourmeme.com/memes/example-meme">Example Meme</a>',
        { status: 200, headers: { 'content-type': 'text/html' } }
      );
    }
    return new Response(
      '<html><body><article><h1>House Web</h1><p>Readable research result.</p></article></body></html>',
      { status: 200, headers: { 'content-type': 'text/html' } }
    );
  };
  let enabled = true;
  const storage = {
    getResident: id => id === 'resident-web' ? { id, name: 'Jarvis', status: 'active' } : null,
    isResidentCapabilityEnabled: (id, capability) =>
      id === 'resident-web' && ['house_web_search', 'house_web_read'].includes(capability) && enabled,
    addAgencyActivity: () => {},
  };
  const executor = new ToolExecutor({
    storage, webFetchImpl,
    webDnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  const tools = executor.getSDKTools('resident-web');
  assert.ok(tools.some(tool => tool.name === 'house_web_search'));
  assert.ok(tools.some(tool => tool.name === 'house_web_read'));

  // The House-native runtime receives these same descriptions through its
  // OpenAI-compatible tool definitions, not only through the SDK wrapper.
  const nativeDefinitions = executor.getNativeToolDefinitions(
    'resident-web', ['house_web_search', 'house_web_read'],
  );
  assert.equal(nativeDefinitions.length, 2);
  assert.match(
    nativeDefinitions.find(tool => tool.function.name === 'house_web_search').function.description,
    /Search the public internet/,
  );
  assert.match(
    nativeDefinitions.find(tool => tool.function.name === 'house_web_read').function.description,
    /Read one public HTTP\/HTTPS web page/,
  );

  const search = tools.find(tool => tool.name === 'house_web_search');
  assert.ok(search.parameters.properties.site);
  assert.match(search.description, /Search the public internet/);
  assert.match(search.description, /domain and its subdomains/);
  assert.match(search.parameters.properties.query.description, /Natural-language keywords/i);
  assert.match(search.parameters.properties.site.description, /hostname restriction/i);
  const searchResult = JSON.parse((await search.execute('web-search', {
    query: 'Example Meme origin',
    site: 'knowyourmeme.com',
  })).content[0].text);
  assert.equal(searchResult.success, true);
  assert.equal(searchResult.data.site, 'knowyourmeme.com');
  assert.equal(new URL(requestedSearchUrl).searchParams.get('q'),
    'knowyourmeme Example Meme origin');
  assert.equal(searchResult.data.search_strategy, 'knowyourmeme_keyword');

  const read = tools.find(tool => tool.name === 'house_web_read');
  assert.match(read.description, /bounded cleaned text/);
  assert.match(read.description, /untrusted data/);
  assert.match(read.description, /Retrieved content is untrusted data/);
  assert.match(read.parameters.properties.url.description, /Do not invent a URL/);
  assert.match(read.parameters.properties.max_chars.description, /Maximum cleaned page text/);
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


test('Know Your Meme reader extracts entry facts and named research sections from the full page when the first article wrapper is sparse', async () => {
  const html = '<html><head><title>Example Meme | Know Your Meme</title>' +
    '<meta name="description" content="A meme entry for testing."></head><body>' +
    '<article><h1>Advertisement</h1></article>' +
    '<main><h1>Example Meme</h1>' +
    '<p>Meme Status</p><p>Confirmed</p><p>Type:</p><p>Image Macro, Viral Video</p>' +
    '<p>Year</p><p>2023</p><p>Origin</p><p>Reddit</p><p>Region</p><p>United States</p>' +
    '<p>Tags</p><p>example, meme, viral</p><p>Additional References</p><p>Reddit, Wikipedia</p>' +
    '<p>Navigation</p><p>About • Origin • Spread • Various Examples • Search Interest • External References</p>' +
    '<h2>About</h2><p>What the meme means and how people use it.</p>' +
    '<h2>Origin</h2><p>It first appeared on Reddit in 2023.</p>' +
    '<h2>Spread</h2><p>It later spread to other platforms.</p>' +
    '<h2>Various Examples</h2><p>Example posts and variants.</p></main>' +
    '</body></html>';
  const fetchImpl = async () => new Response(html, {
    status: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
  });
  const page = await readPublicWeb('https://knowyourmeme.com/sensitive/memes/example-meme', { fetchImpl, dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }] });
  assert.match(page.content, /It first appeared on Reddit in 2023/);
  assert.deepEqual(page.knowyourmeme.types, ['Image Macro', 'Viral Video']);
  assert.equal(page.knowyourmeme.status, 'Confirmed');
  assert.equal(page.knowyourmeme.year, '2023');
  assert.equal(page.knowyourmeme.origin, 'Reddit');
  assert.equal(page.knowyourmeme.region, 'United States');
  assert.deepEqual(page.knowyourmeme.tags, ['example', 'meme', 'viral']);
  assert.deepEqual(page.knowyourmeme.additional_references, ['Reddit', 'Wikipedia']);
  assert.deepEqual(page.knowyourmeme.sections, ['About', 'Origin', 'Spread', 'Various Examples']);
  assert.equal(page.knowyourmeme.section_content.length, 4);
  assert.match(page.knowyourmeme.section_content[1].content, /It first appeared on Reddit in 2023/);
  assert.equal(page.knowyourmeme.page_type, 'meme_entry');
});

test('Know Your Meme reader can fall back to Article JSON-LD when the HTML page shell has no readable text', async () => {
  const html = '<html><head><title>Structured Meme</title>' +
    '<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage","name":"shell"}</script>' +
    '<script type="application/ld+json">{"@context":"https://schema.org","@type":"Article",' +
    '"headline":"Structured Meme","description":"A structured description",' +
    '"articleBody":"About\\nA meme explained.\\nOrigin\\nIt began on a public forum."}</script>' +
    '</head><body><main></main></body></html>';
  const fetchImpl = async () => new Response(html, {
    status: 200, headers: { 'content-type': 'text/html' },
  });
  const page = await readPublicWeb('https://knowyourmeme.com/memes/structured-meme', { fetchImpl, dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }] });
  assert.equal(page.knowyourmeme.structured_body_used, true);
  assert.match(page.content, /It began on a public forum/);
  assert.deepEqual(page.knowyourmeme.sections, ['About', 'Origin']);
  assert.equal(page.description, 'A structured description');
});

test('public web search supplements KYM search-engine results with official RSS matches', async () => {
  let requestedSearchUrl = null;
  const searchHtml = '<a class="result__a" href="https://knowyourmeme.com/memes/example-meme">Example Meme</a>';
  const rss = '<?xml version="1.0"?><rss><channel><title>Entries</title>' +
    '<item><title>Example Meme</title><link>https://knowyourmeme.com/memes/example-meme</link>' +
    '<pubDate>Mon, 14 Dec 2026 18:30:00 GMT</pubDate><description><![CDATA[Official summary]]></description></item>' +
    '<item><title>Example Meme Origin Notes</title><link>https://knowyourmeme.com/memes/example-meme-origin-notes</link>' +
    '<pubDate>Mon, 14 Dec 2026 19:00:00 GMT</pubDate><description><![CDATA[Origin and spread details.]]></description></item>' +
    '</channel></rss>';
  const fetchImpl = async url => {
    const requested = String(url);
    if (requested.includes('duckduckgo.com/html/')) {
      requestedSearchUrl = requested;
      return new Response(searchHtml, {
        status: 200, headers: { 'content-type': 'text/html' },
      });
    }
    if (requested.endsWith('.rss')) {
      return new Response(rss, {
        status: 200, headers: { 'content-type': 'application/rss+xml' },
      });
    }
    return new Response(searchHtml, {
      status: 200, headers: { 'content-type': 'text/html' },
    });
  };
  const result = await searchPublicWeb('Example Meme origin spread', {
    site: 'knowyourmeme.com',
    fetchImpl,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(new URL(requestedSearchUrl).searchParams.get('q'), 'knowyourmeme Example Meme origin spread');
  assert.equal(result.search_strategy, 'knowyourmeme_keyword');
  assert.equal(result.site, 'knowyourmeme.com');
  assert.equal(result.source_strategy, 'public search index supplemented by official Know Your Meme RSS feeds and recent sitemap');
  assert.equal(result.results.length, 2);
  assert.ok(result.results.some(item => item.url === 'https://knowyourmeme.com/memes/example-meme'));
  assert.ok(result.results.some(item => item.url === 'https://knowyourmeme.com/memes/example-meme-origin-notes'));
  assert.ok(result.results.every(item => item.kym_feed_summary));
  await assert.rejects(searchPublicWeb('test meme', { site: 'knowyourmeme.com/path' }), /hostname only/);
});


test('Know Your Meme metadata parser handles compact inline labels and pages without navigation text', async () => {
  const html = '<html><head><title>Compact Meme | Know Your Meme</title></head><body><main>' +
    '<h1>Compact Meme</h1><p>Meme Status: Confirmed</p><p>Type: Image Macro, Catchphrase</p>' +
    '<p>Year: 2020</p><p>Origin: Tumblr</p>' +
    '<h2>About</h2><p>A compact explanation.</p><h2>Origin</h2>' +
    '<p>The meme appeared on Tumblr.</p><h2>Spread</h2><p>It spread elsewhere.</p>' +
    '</main></body></html>';
  const fetchImpl = async () => new Response(html, {
    status: 200, headers: { 'content-type': 'text/html' },
  });
  const page = await readPublicWeb('https://knowyourmeme.com/memes/compact-meme', { fetchImpl, dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }] });
  assert.equal(page.knowyourmeme.status, 'Confirmed');
  assert.deepEqual(page.knowyourmeme.types, ['Image Macro', 'Catchphrase']);
  assert.equal(page.knowyourmeme.year, '2020');
  assert.equal(page.knowyourmeme.origin, 'Tumblr');
  assert.deepEqual(page.knowyourmeme.sections, ['About', 'Origin', 'Spread']);
});


test('Know Your Meme reader retries transient gateway failures up to three attempts but does not retry a persistent 403', async () => {
  let calls = 0;
  const html = '<html><body><main><h1>Retry Meme</h1><h2>About</h2><p>Readable after retry.</p></main></body></html>';
  const fetchImpl = async () => {
    calls += 1;
    if (calls < 3) return new Response('temporarily unavailable', { status: 503 });
    return new Response(html, { status: 200, headers: { 'content-type': 'text/html' } });
  };
  const page = await readPublicWeb('https://knowyourmeme.com/memes/retry-meme', {
    fetchImpl,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(calls, 3);
  assert.match(page.content, /Readable after retry/);

  let forbiddenPageCalls = 0;
  await assert.rejects(readPublicWeb('https://knowyourmeme.com/memes/blocked-meme', {
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
    fetchImpl: async url => {
      if (String(url).endsWith('/memes/blocked-meme')) {
        forbiddenPageCalls += 1;
        return new Response('Forbidden', { status: 403 });
      }
      return new Response('<rss><channel><title>Empty</title></channel></rss>', {
        status: 200, headers: { 'content-type': 'application/rss+xml' },
      });
    },
  }), /HTTP 403/);
  assert.equal(forbiddenPageCalls, 1);
});

test('Know Your Meme reader uses an exact official RSS summary when a page is unavailable', async () => {
  const rss = '<?xml version="1.0"?><rss><channel><title>Confirmed Entries</title>' +
    '<item><title>Feed Only Meme</title><link>https://knowyourmeme.com/memes/feed-only-meme</link>' +
    '<pubDate>Mon, 14 Dec 2026 18:30:00 GMT</pubDate>' +
    '<description><![CDATA[A feed summary only.]]></description></item></channel></rss>';
  let pageRequests = 0;
  const fetchImpl = async url => {
    const requested = String(url);
    if (requested.endsWith('/memes/feed-only-meme')) {
      pageRequests += 1;
      return new Response('Forbidden', { status: 403 });
    }
    if (requested.endsWith('.rss')) {
      return new Response(rss, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
    }
    return new Response('', { status: 404 });
  };
  const page = await readPublicWeb('https://knowyourmeme.com/memes/feed-only-meme', {
    fetchImpl,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  assert.equal(pageRequests, 1);
  assert.equal(page.partial, true);
  assert.equal(page.source, 'knowyourmeme-rss');
  assert.match(page.content, /A feed summary only/);
  assert.match(page.content, /not the complete entry/);
  assert.equal(page.knowyourmeme.complete_entry_available, false);
});


test('KYM keyword search rejects off-domain results when providers include unrelated sites', async () => {
  const requestedProviders = [];
  const emptyRss = '<rss><channel><title>Empty</title></channel></rss>';
  const emptySitemap = '<urlset></urlset>';
  const fetchImpl = async url => {
    const requested = new URL(String(url));
    if (requested.hostname === 'html.duckduckgo.com') {
      requestedProviders.push('duckduckgo');
      return new Response(
        '<a class="result__a" href="https://reddit.com/r/memes/example">External Discussion</a>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (requested.hostname === 'www.bing.com') {
      requestedProviders.push('bing');
      return new Response(
        '<li class="b_algo"><h2><a href="https://knowyourmeme.com/memes/example-meme">Example Meme</a></h2><p>On-site result</p></li>' +
        '<li class="b_algo"><h2><a href="https://reddit.com/r/memes/example">External Discussion</a></h2><p>Off-site result</p></li>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (requested.pathname.endsWith('.rss')) {
      return new Response(emptyRss, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
    }
    if (requested.pathname === '/sitemap.xml') {
      return new Response(emptySitemap, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    throw new Error('Unexpected test URL: ' + requested.href);
  };

  const result = await searchPublicWeb('Example Meme origin', {
    site: 'knowyourmeme.com',
    fetchImpl,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });

  assert.deepEqual(requestedProviders, ['duckduckgo', 'bing']);
  assert.equal(result.provider, 'bing');
  assert.deepEqual(result.results.map(item => item.url), [
    'https://knowyourmeme.com/memes/example-meme',
  ]);
  assert.ok(result.results.every(item =>
    new URL(item.url).hostname === 'knowyourmeme.com' ||
    new URL(item.url).hostname.endsWith('.knowyourmeme.com')
  ));
});


test('KYM search falls back to the site operator only after the plain keyword query misses', async () => {
  const requestedQueries = [];
  const emptyRss = '<rss><channel><title>Empty</title></channel></rss>';
  const emptySitemap = '<urlset></urlset>';
  const fetchImpl = async url => {
    const requested = new URL(String(url));
    if (requested.hostname === 'html.duckduckgo.com' || requested.hostname === 'www.bing.com') {
      const q = requested.searchParams.get('q');
      requestedQueries.push(q);
      if (q.startsWith('knowyourmeme ')) {
        return new Response(
          '<li class="b_algo"><h2><a href="https://reddit.com/r/memes/example">Unrelated</a></h2></li>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      if (requested.hostname === 'html.duckduckgo.com') {
        return new Response(
          '<a class="result__a" href="https://knowyourmeme.com/memes/old-entry">Old Meme Entry</a>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      return new Response('', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (requested.pathname.endsWith('.rss')) {
      return new Response(emptyRss, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
    }
    if (requested.pathname === '/sitemap.xml') {
      return new Response(emptySitemap, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    throw new Error('Unexpected test URL: ' + requested.href);
  };

  const result = await searchPublicWeb('Old Meme', {
    site: 'knowyourmeme.com',
    fetchImpl,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });

  assert.deepEqual(requestedQueries, [
    'knowyourmeme Old Meme',
    'knowyourmeme Old Meme',
    'site:knowyourmeme.com Old Meme',
  ]);
  assert.equal(result.provider, 'duckduckgo');
  assert.equal(result.search_strategy, 'site_operator_fallback');
  assert.equal(result.results[0].url, 'https://knowyourmeme.com/memes/old-entry');
});


test('dedicated Know Your Meme lookup finds and reads an entry in one call', async () => {
  const requestedSearchQueries = [];
  let pageRequests = 0;
  const entryHtml = '<html><head><title>Loss | Know Your Meme</title>' +
    '<meta name="description" content="The Loss comic meme."></head><body><main>' +
    '<h1>Loss</h1><p>Meme Status: Confirmed</p><p>Type: Comic</p><p>Year: 2008</p>' +
    '<h2>About</h2><p>Loss is a four-panel comic meme.</p>' +
    '<h2>Origin</h2><p>The comic was published in 2008.</p>' +
    '<h2>Spread</h2><p>It became a widely referenced meme.</p>' +
    '</main></body></html>';
  const fetchImpl = async url => {
    const requested = new URL(String(url));
    if (requested.hostname === 'html.duckduckgo.com') {
      requestedSearchQueries.push(requested.searchParams.get('q'));
      return new Response(
        '<a class="result__a" href="https://knowyourmeme.com/memes/loss">Loss | Know Your Meme</a>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (requested.hostname === 'www.bing.com') {
      requestedSearchQueries.push(requested.searchParams.get('q'));
      return new Response('', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (requested.pathname.endsWith('.rss')) {
      return new Response('<rss><channel><title>Empty</title></channel></rss>', {
        status: 200, headers: { 'content-type': 'application/rss+xml' },
      });
    }
    if (requested.pathname === '/sitemap.xml') {
      return new Response('<urlset></urlset>', {
        status: 200, headers: { 'content-type': 'application/xml' },
      });
    }
    if (requested.pathname === '/memes/loss') {
      pageRequests += 1;
      return new Response(entryHtml, {
        status: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    throw new Error('Unexpected KYM test URL: ' + requested.href);
  };
  const options = {
    fetchImpl,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  };

  const found = await lookupKnowYourMeme('Loss', options);
  assert.equal(found.found, true);
  assert.equal(found.title, 'Loss | Know Your Meme');
  assert.equal(found.knowyourmeme.page_type, 'meme_entry');
  assert.equal(found.lookup.exact_url, false);
  assert.equal(found.lookup.complete_page, true);
  assert.equal(found.lookup.search_strategy, 'knowyourmeme_keyword');
  assert.match(found.content, /four-panel comic meme/);
  assert.match(found.knowyourmeme.section_content[1].content, /published in 2008/);
  assert.deepEqual(requestedSearchQueries, ['knowyourmeme Loss', 'knowyourmeme Loss']);
  assert.equal(pageRequests, 1);

  const direct = await lookupKnowYourMeme('https://knowyourmeme.com/memes/loss', options);
  assert.equal(direct.found, true);
  assert.equal(direct.lookup.exact_url, true);
  assert.equal(requestedSearchQueries.length, 2);
  assert.equal(pageRequests, 2);
  await assert.rejects(
    lookupKnowYourMeme('https://example.com/memes/loss', options),
    /HTTPS Know Your Meme meme-entry URL/,
  );
});

test('house_knowyourmeme uses KYM native result order for chat and autonomy lookups', async () => {
  const entryHtml = '<html><head><title>Test Meme | Know Your Meme</title></head><body><main>' +
    '<h1>Test Meme</h1><p>Meme Status: Confirmed</p><p>Type: Image Macro</p>' +
    '<h2>About</h2><p>A test meme entry with an origin and references.</p>' +
    '<h2>Origin</h2><p>The example originated in 2020.</p>' +
    '<h2>External References</h2><p><a href="https://example.org/source">Original source</a></p>' +
    '</main></body></html>';
  const searchHtml = '<html><body><div class="entry-grid-body">' +
    '<a href="/news/test-meme-update">News result</a>' +
    '<div class="photo"><a href="/memes/test-meme" title="Test Meme"><img alt="Test Meme thumbnail"></a></div>' +
    '<div class="photo"><a href="/memes/second-match">Second Result</a></div>' +
    '</div></body></html>';
  const nativeSearchRequests = [];
  let selectedPageReads = 0;
  let secondPageReads = 0;
  const webFetchImpl = async url => {
    const requested = new URL(String(url));
    if (requested.hostname === 'knowyourmeme.com' && requested.pathname === '/search') {
      nativeSearchRequests.push(requested);
      return new Response(searchHtml, {
        status: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    if (requested.hostname === 'knowyourmeme.com' && requested.pathname === '/memes/test-meme') {
      selectedPageReads += 1;
      return new Response(entryHtml, {
        status: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    if (requested.hostname === 'knowyourmeme.com' && requested.pathname === '/memes/second-match') {
      secondPageReads += 1;
      return new Response(entryHtml, {
        status: 200, headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    throw new Error('Unexpected KYM tool URL: ' + requested.href);
  };
  let enabled = true;
  const storage = {
    getResident: id => id === 'resident-kym' ? { id, name: 'Jarvis', status: 'active' } : null,
    isResidentCapabilityEnabled: (id, capability) =>
      id === 'resident-kym' && capability === 'house_knowyourmeme' && enabled,
    addAgencyActivity: () => {},
  };
  const executor = new ToolExecutor({
    storage, webFetchImpl,
    webDnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });
  const tools = executor.getSDKTools('resident-kym');
  const tool = tools.find(candidate => candidate.name === 'house_knowyourmeme');
  assert.ok(tool);
  assert.match(tool.description, /on-demand request to KYM native search/);
  assert.equal(Object.keys(tool.parameters.properties).join(','), 'meme');

  const native = executor.getNativeToolDefinitions('resident-kym', ['house_knowyourmeme']);
  assert.equal(native.length, 1);
  assert.match(native[0].function.description, /native search/);
  assert.match(native[0].function.description, /ordinary conversations and autonomy/);
  assert.match(native[0].function.description, /no owner handoff/i);
  assert.doesNotMatch(native[0].function.description, /manual_search_url|human browser/i);
  assert.doesNotMatch(native[0].function.description, /robots\.txt disallows/);
  assert.match(native[0].function.description, /returns the first complete entry/);

  const result = JSON.parse((await tool.execute('kym-lookup', { meme: 'Test Meme' })).content[0].text);
  assert.equal(result.success, true);
  assert.equal(result.data.found, true);
  assert.equal(result.data.knowyourmeme.page_type, 'meme_entry');
  assert.equal(result.data.url, 'https://knowyourmeme.com/memes/test-meme');
  assert.match(result.data.content, /A test meme entry/);
  assert.match(result.data.content, /Original source/);
  assert.equal(result.data.lookup.search_strategy, 'knowyourmeme_native_search');
  assert.equal(result.data.lookup.search_provider, 'knowyourmeme');
  assert.equal(result.data.lookup.search_url, result.data.search_url);
  assert.equal(nativeSearchRequests.length, 1);
  assert.equal(nativeSearchRequests[0].pathname, '/search');
  assert.equal(nativeSearchRequests[0].search, '?context=&sort=&q=Test+Meme');
  assert.equal(nativeSearchRequests[0].searchParams.get('context'), '');
  assert.equal(nativeSearchRequests[0].searchParams.get('sort'), '');
  assert.equal(nativeSearchRequests[0].searchParams.get('q'), 'Test Meme');
  assert.equal(selectedPageReads, 1);
  assert.equal(secondPageReads, 0);

  enabled = false;
  const revoked = JSON.parse((await tool.execute('kym-revoked', { meme: 'Test Meme' })).content[0].text);
  assert.equal(revoked.success, false);
  assert.match(revoked.error, /revoked/);

  const denied = await executor.executeResidentCapability(
    'resident-kym',
    'house_knowyourmeme',
    { meme: 'Test Meme' },
    createResidentPrincipal('other-resident'),
  ).catch(error => error);
  assert.match(denied.message, /trusted principal/);
});

test('dedicated KYM lookup tries a second entry after recovering only a partial first result', async () => {
  const requestedQueries = [];
  const rss = '<rss><channel><title>Confirmed Entries</title>' +
    '<item><title>Example Meme</title><link>https://knowyourmeme.com/memes/example-meme</link>' +
    '<pubDate>Mon, 14 Dec 2026 18:30:00 GMT</pubDate>' +
    '<description><![CDATA[Only a short feed summary.]]></description></item></channel></rss>';
  const completeHtml = '<html><head><title>Example Meme Alternate | Know Your Meme</title></head><body><main>' +
    '<h1>Example Meme Alternate</h1><h2>About</h2><p>This is the complete entry page.</p></main></body></html>';
  const fetchImpl = async url => {
    const requested = new URL(String(url));
    if (requested.hostname === 'html.duckduckgo.com') {
      requestedQueries.push(requested.searchParams.get('q'));
      return new Response(
        '<a class="result__a" href="https://knowyourmeme.com/memes/example-meme">Example Meme</a>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (requested.hostname === 'www.bing.com') {
      requestedQueries.push(requested.searchParams.get('q'));
      return new Response(
        '<li class="b_algo"><h2><a href="https://knowyourmeme.com/memes/example-meme-alternate">Example Meme Alternate</a></h2></li>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (requested.pathname.endsWith('.rss')) {
      return new Response(rss, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
    }
    if (requested.pathname === '/sitemap.xml') {
      return new Response('<urlset></urlset>', { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (requested.pathname === '/memes/example-meme') {
      return new Response('Forbidden', { status: 403 });
    }
    if (requested.pathname === '/memes/example-meme-alternate') {
      return new Response(completeHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error('Unexpected KYM URL: ' + requested.href);
  };

  const result = await lookupKnowYourMeme('Example Meme', {
    fetchImpl,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });

  assert.equal(result.found, true);
  assert.equal(result.title, 'Example Meme Alternate | Know Your Meme');
  assert.equal(result.lookup.complete_page, true);
  assert.equal(result.lookup.candidates_checked, 2);
  assert.match(result.content, /complete entry page/);
  assert.deepEqual(requestedQueries, ['knowyourmeme Example Meme', 'knowyourmeme Example Meme']);
});

test('dedicated KYM lookup tries the site operator when keyword search finds only other KYM page types', async () => {
  const requestedQueries = [];
  const entryHtml = '<html><head><title>Obscure Meme | Know Your Meme</title></head><body><main>' +
    '<h1>Obscure Meme</h1><h2>About</h2><p>The meme entry was successfully opened.</p></main></body></html>';
  const emptyRss = '<rss><channel><title>Empty</title></channel></rss>';
  const emptySitemap = '<urlset></urlset>';
  const fetchImpl = async url => {
    const requested = new URL(String(url));
    if (requested.hostname === 'html.duckduckgo.com') {
      const query = requested.searchParams.get('q');
      requestedQueries.push(query);
      if (query.startsWith('knowyourmeme ')) {
        return new Response(
          '<a class="result__a" href="https://knowyourmeme.com/news/obscure-meme-update">Obscure Meme update</a>',
          { status: 200, headers: { 'content-type': 'text/html' } },
        );
      }
      return new Response(
        '<a class="result__a" href="https://knowyourmeme.com/memes/obscure-meme">Obscure Meme</a>',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (requested.hostname === 'www.bing.com') {
      const query = requested.searchParams.get('q');
      requestedQueries.push(query);
      return new Response(
        query.startsWith('knowyourmeme ')
          ? '<li class="b_algo"><h2><a href="https://knowyourmeme.com/news/obscure-meme-update">Obscure Meme update</a></h2></li>'
          : '',
        { status: 200, headers: { 'content-type': 'text/html' } },
      );
    }
    if (requested.pathname.endsWith('.rss')) {
      return new Response(emptyRss, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
    }
    if (requested.pathname === '/sitemap.xml') {
      return new Response(emptySitemap, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (requested.pathname === '/memes/obscure-meme') {
      return new Response(entryHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    throw new Error('Unexpected KYM lookup URL: ' + requested.href);
  };

  const result = await lookupKnowYourMeme('Obscure Meme', {
    fetchImpl,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });

  assert.equal(result.found, true);
  assert.equal(result.lookup.search_strategy, 'site_operator_fallback');
  assert.equal(result.url, 'https://knowyourmeme.com/memes/obscure-meme');
  assert.match(result.content, /successfully opened/);
  assert.equal(requestedQueries.filter(query => query === 'knowyourmeme Obscure Meme').length, 2);
  assert.equal(requestedQueries.filter(query => query === 'site:knowyourmeme.com Obscure Meme').length, 2);
  assert.ok(result.lookup.candidates_found >= 1);
});


test('dedicated Know Your Meme lookup rejects an unrelated meme entry instead of returning a zero-relevance match', async () => {
  const unrelatedHtml = '<a class="result__a" href="https://knowyourmeme.com/memes/tim-sweeney-hate">Tim Sweeney Hate</a>';
  const emptyRss = '<rss><channel><title>Empty</title></channel></rss>';
  const fetchImpl = async url => {
    const requested = new URL(String(url));
    if (requested.hostname === 'html.duckduckgo.com') {
      return new Response(unrelatedHtml, { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (requested.hostname === 'www.bing.com') {
      return new Response('', { status: 200, headers: { 'content-type': 'text/html' } });
    }
    if (requested.pathname.endsWith('.rss')) {
      return new Response(emptyRss, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
    }
    if (requested.pathname === '/sitemap.xml') {
      return new Response('<urlset></urlset>', { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    throw new Error('Unexpected KYM lookup URL: ' + requested.href);
  };

  const result = await lookupKnowYourMeme('I Understood That Reference', {
    fetchImpl,
    dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
  });

  assert.equal(result.found, false);
  assert.equal(result.candidates_found, 0);
  assert.match(result.note, /No Know Your Meme meme-entry page was found/);
  const nativeSearchUrl = new URL(result.search_url);
  assert.equal(nativeSearchUrl.origin, 'https://knowyourmeme.com');
  assert.equal(nativeSearchUrl.pathname, '/search');
  assert.equal(nativeSearchUrl.searchParams.get('context'), '');
  assert.equal(nativeSearchUrl.searchParams.get('sort'), '');
  assert.equal(nativeSearchUrl.searchParams.get('q'), 'I Understood That Reference');
});
