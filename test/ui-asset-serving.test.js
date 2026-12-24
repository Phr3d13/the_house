import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HouseServer } from './helpers/server.js';

const serverSource = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
const clientSource = await readFile(new URL('../src/ui/client.js', import.meta.url), 'utf8');
const designSystemCss = await readFile(new URL('../src/ui/design-system.css', import.meta.url), 'utf8');

test('server serves all linked favicon PNGs as raw image bytes', () => {
  assert.match(serverSource, /favicon-16x16\.png/);
  assert.match(serverSource, /favicon-32x32\.png/);
  assert.match(serverSource, /favicon-96x96\.png/);
  assert.match(serverSource, /'Content-Type': 'image\/png'/);
  assert.match(serverSource, /Buffer\.isBuffer\(response\.body\)/);
});

test('server serves HTML and browser modules from the installed source tree, not the writable data directory', () => {
  assert.match(serverSource, /readFile\(resolve\(SERVER_SOURCE_DIR, '\.\.', 'index\.html'\)/);
  assert.match(serverSource, /readFile\(resolve\(SERVER_SOURCE_DIR, 'ui\/client\.js'\)/);
  assert.match(serverSource, /readFile\(resolve\(SERVER_SOURCE_DIR, 'ui\/model-catalog\.js'\)/);
  assert.match(serverSource, /readFile\(resolve\(SERVER_SOURCE_DIR, 'ui\/work-recovery-counts\.js'\)/);
  assert.match(serverSource, /pathname === '\/src\/ui\/work-recovery-counts\.js'/);
  assert.doesNotMatch(serverSource, /readFile\(resolve\(this\.dataDir, '\.\.', '(?:index\.html|src\/ui\/client\.js)'\)/);
});

test('conversation selection reports fetch, parse, and render timings without logging conversation content', () => {
  assert.match(clientSource, /\[House UI timing\] Resident selection/);
  assert.match(clientSource, /\[House UI timing\] Conversation history/);
  for (const field of ['discoveryFetchMs', 'discoveryParseMs', 'historyFetchMs', 'historyParseMs', 'historyRenderMs', 'selectionToHistoryReadyMs']) {
    assert.ok(clientSource.includes(field), `expected timing field ${field}`);
  }
  assert.doesNotMatch(clientSource, /console\.(?:info|log)\([^\n]*(?:message\.content|messages\.map)/);
});


test('server exposes a no-store UI fingerprint and embeds the served version in HTML', () => {
  assert.match(serverSource, /async function getUiClientVersion\(\)/);
  assert.match(serverSource, /pathname === '\/client-version'/);
  assert.match(serverSource, /Cache-Control': 'no-store'/);
  assert.match(serverSource, /house-client-version/);
  assert.match(serverSource, /src="\/src\/ui\/client\.js\?v=/);
  assert.match(serverSource, /model-catalog\.js\?v=/);
  assert.match(serverSource, /createHash\('sha256'\)/);
});

test('browser receives immediate UI update events and checks the version on SSE reconnect', () => {
  assert.ok(serverSource.includes('watchUiAssets'));
  assert.ok(serverSource.includes("type: 'client.update_available'"));
  assert.ok(serverSource.includes('eventBus.publish'));
  assert.ok(clientSource.includes('source.addEventListener("client.update_available"'));
  assert.ok(clientSource.includes('void checkClientVersion(); // Reconcile updates missed while disconnected.'));
  assert.ok(!clientSource.includes('window.setInterval(() => { void checkClientVersion(); maybeReloadForClientUpdate(); }, 10_000)'));
  assert.ok(clientSource.includes('fetch("/client-version"'));
  assert.ok(clientSource.includes('HOUSE_CLIENT_VERSION && result.version === HOUSE_CLIENT_VERSION'));
});
test('browser detects stale UI assets and defers automatic reload during active work', () => {
  assert.match(clientSource, /function checkClientVersion\(\)/);
  assert.match(clientSource, /fetch\("\/client-version"/);
  assert.match(clientSource, /clientUpdatePending/);
  assert.match(clientSource, /function hasActiveUiWork\(\)/);
  assert.match(clientSource, /sendingResidentIds\.size > 0/);
  assert.match(clientSource, /Boolean\(activeTurnId\)/);
  assert.match(clientSource, /isCancellingTurn/);
  assert.match(clientSource, /modalOpen/);
  assert.match(clientSource, /window\.location\.reload\(\)/);
  assert.match(clientSource, /maybeReloadForClientUpdate\(\)/);
});

test('owner authentication uses an in-page password form compatible with browser password managers', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, /<form id="ownerLoginForm" method="post" action="\/api\/auth\/login" autocomplete="on">/);
  assert.match(html, /type="password" id="ownerApiKey" name="password"/);
  assert.match(html, /autocomplete="current-password"/);
  assert.match(clientSource, /function requestOwnerLogin\(\)/);
  assert.match(clientSource, /ownerLoginForm\?\.addEventListener\("submit"/);
  assert.match(clientSource, /JSON\.stringify\(\{ api_key: apiKey \}\)/);
  assert.match(clientSource, /ownerApiKeyInput\.value = ""/);
  assert.doesNotMatch(clientSource, /window\.prompt\("Enter the House owner API key/);
  assert.doesNotMatch(clientSource, /localStorage\.(?:setItem|getItem).*api.?key/i);
});


test('approval polling reauthenticates expired owner sessions and prevents overlapping polls', async () => {
  assert.match(clientSource, /let toolApprovalPollInFlight = false/);
  assert.match(clientSource, /if \(toolApprovalPollInFlight\) return/);
  assert.match(clientSource, /const response = await apiFetch\(\`\$\{API_BASE_URL\}\/tool-approvals\`/);
  assert.doesNotMatch(clientSource, /response\.status === 401\)[\s\S]{0,180}clearInterval\(toolApprovalRefreshTimer\)/);
  assert.match(clientSource, /finally \{\s*toolApprovalPollInFlight = false;\s*\}/);
  assert.match(clientSource, /startToolApprovalWatch\(\);/);
});


test('disabled autonomy is not rendered as an active lifecycle phase', () => {
  assert.match(clientSource, /if \(state\.enabled !== true\) return "Autonomy disabled"/);
  assert.ok(
    clientSource.indexOf('if (state.live_turn_status && liveLabels[state.live_turn_status])') <
    clientSource.indexOf('if (state.enabled !== true) return "Autonomy disabled"'),
    'real live turn activity must remain visible when autonomy is disabled',
  );
  assert.ok(
    clientSource.indexOf('if (state.enabled !== true) return "Autonomy disabled"') <
    clientSource.indexOf('if (state.phase === "considering" && state.mode === "awake") return "Considering"'),
    'stale considering state must not override disabled autonomy',
  );
});


test('resident inference usage telemetry is exposed without conversation content and rendered in the server UI', async () => {
  const server = await readFile(new URL('../src/server.js', import.meta.url), 'utf8');
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(server.includes("inference-usage"), "resident inference usage endpoint is registered");
  assert.match(server, /getInferenceUsageSummary\(\{ resident_id: residentId \}\)/);
  assert.match(server, /listInferenceInvocations\(\{/);
  assert.match(server, /Resident not found/);
  assert.match(html, /id="inferenceUsagePanel"/);
  assert.match(clientSource, /loadInferenceUsage\(residentId\)/);
  assert.match(clientSource, /average_time_to_first_content_ms/);
  assert.match(html, /inference-usage-history/);
});


test('server serves and fingerprints every imported browser helper module', () => {
  assert.match(serverSource, /resolve\(SERVER_SOURCE_DIR, 'ui\/date-time\.js'\)/);
  assert.match(serverSource, /pathname === '\/src\/ui\/date-time\.js'/);
  assert.match(serverSource, /date-time\.js\?v=/);
  assert.match(clientSource, /from "\.\/date-time\.js"/);
  assert.match(serverSource, /resolve\(SERVER_SOURCE_DIR, 'ui\/active-workspace\.js'\)/);
  assert.match(serverSource, /pathname === '\/src\/ui\/active-workspace\.js'/);
  assert.match(serverSource, /active-workspace\.js\?v=/);
  assert.match(clientSource, /from "\.\/active-workspace\.js"/);
  assert.match(serverSource, /resolve\(SERVER_SOURCE_DIR, 'ui\/work-recovery-counts\.js'\)/);
  assert.match(serverSource, /resolve\(SERVER_SOURCE_DIR, 'model-catalog-search\.js'\)/);
  assert.match(serverSource, /pathname === '\/src\/model-catalog-search\.js'/);
  assert.match(serverSource, /model-catalog-search\.js\?v=/);
  assert.match(clientSource, /from "\.\.\/model-catalog-search\.js"/);
  assert.match(serverSource, /resolve\(SERVER_SOURCE_DIR, 'ui\/host-resource-status\.js'\)/);
  assert.match(serverSource, /resolve\(SERVER_SOURCE_DIR, 'ui\/directory-access-manager\.js'\)/);
  assert.match(serverSource, /pathname === '\/src\/ui\/directory-access-manager\.js'/);
  assert.match(serverSource, /directory-access-manager\.js\?v=/);
  assert.match(clientSource, /from "\.\/directory-access-manager\.js"/);
  assert.match(serverSource, /pathname === '\/src\/ui\/host-resource-status\.js'/);
  assert.match(serverSource, /work-recovery-counts\.js\?v=/);
  assert.match(serverSource, /host-resource-status\.js\?v=/);
  assert.match(clientSource, /from "\.\/work-recovery-counts\.js"/);
  assert.match(clientSource, /from "\.\/host-resource-status\.js"/);
});

test('server serves, fingerprints, and versions every static import in the browser client', () => {
  const imports = [...clientSource.matchAll(/from\s+["']([^"']+)["']/g)]
    .map(match => match[1])
    .filter(specifier => (specifier.startsWith('./') || specifier.startsWith('../')) && specifier.endsWith('.js'));
  assert.ok(imports.length > 0, 'expected the browser client to have local module imports');
  const clientHandlerStart = serverSource.indexOf('const clientScript =');
  assert.ok(clientHandlerStart >= 0, 'expected a server route for the browser client module');
  const clientHandlerEnd = serverSource.indexOf('return {', clientHandlerStart);
  const clientHandler = serverSource.slice(clientHandlerStart, clientHandlerEnd);

  for (const specifier of imports) {
    const isUiModule = specifier.startsWith('./');
    const filePath = specifier.replace(/^\.\.?\//, '');
    const repositoryPath = isUiModule ? `ui/${filePath}` : filePath;
    const routePath = isUiModule ? `/src/ui/${filePath}` : `/src/${filePath}`;

    assert.ok(
      serverSource.includes(`pathname === '${routePath}'`),
      `server must serve imported browser module ${specifier} at ${routePath}`,
    );
    assert.ok(
      serverSource.includes(`resolve(SERVER_SOURCE_DIR, '${repositoryPath}')`),
      `UI version fingerprint must include imported browser module ${specifier}`,
    );
    assert.ok(
      clientHandler.includes(`replace('from "${specifier}"'`),
      `client response must version imported browser module ${specifier}`,
    );
  }
});

test('server serves and fingerprints the shared dialog-focus browser module', () => {
  assert.match(serverSource, /resolve\(SERVER_SOURCE_DIR, 'ui\/dialog-focus\.js'\)/);
  assert.match(serverSource, /pathname === '\/src\/ui\/dialog-focus\.js'/);
  assert.match(serverSource, /dialog-focus\.js\?v=/);
  assert.match(clientSource, /from "\.\/dialog-focus\.js"/);
});

test('server serves and fingerprints the shared design-system stylesheet', async () => {
  const html = await readFile(new URL('../index.html', import.meta.url), 'utf8');
  assert.ok(html.includes('href="/src/ui/design-system.css"'));
  assert.ok(serverSource.includes("resolve(SERVER_SOURCE_DIR, 'ui/design-system.css')"));
  assert.ok(serverSource.includes("pathname === '/src/ui/design-system.css'"));
  assert.ok(serverSource.includes("'Content-Type': 'text/css; charset=utf-8'"));
  assert.ok(serverSource.includes('design-system.css?v='));
  assert.ok(designSystemCss.includes('--house-bg'));
  assert.ok(designSystemCss.includes('prefers-reduced-motion: reduce'));
});


async function startIsolatedAssetServer(t) {
  const directory = await mkdtemp(join(tmpdir(), 'house-ui-assets-'));
  const server = new HouseServer({ dataDir: directory });
  server.port = 0;
  server.initialize = async function initializeUiAssetTest() {
    await this.storage.initialize();
    this.storage.setServerInstance(this);
    this.toolExecutor.setStorage(this.storage);
    this.isInitialized = true;
  };

  await server.start();
  const baseUrl = `http://127.0.0.1:${server.server.address().port}`;
  t.after(async () => {
    await server.stop();
    await rm(directory, { recursive: true, force: true });
  });
  return baseUrl;
}

test('server serves and fingerprints the shared product-navigation modules and their dependencies', async t => {
  const baseUrl = await startIsolatedAssetServer(t);
  const clientResponse = await fetch(`${baseUrl}/src/ui/client.js?v=asset-test`);
  const clientScript = await clientResponse.text();
  assert.equal(clientResponse.status, 200);
  assert.match(clientScript, /from "\.\/product-navigation\.js\?v=[a-f0-9]{64}"/);

  const moduleResponse = await fetch(`${baseUrl}/src/ui/product-navigation.js?v=asset-test`);
  const moduleScript = await moduleResponse.text();
  assert.equal(moduleResponse.status, 200);
  assert.equal(moduleResponse.headers.get('content-type'), 'text/javascript; charset=utf-8');
  const versionedImports = [...moduleScript.matchAll(/from "\.\/([^"?]+)\?v=[a-f0-9]{64}"/g)]
    .map(match => match[1]);
  for (const dependency of ['product-navigation-plan.js', 'navigation-model.js', 'dialog-focus.js']) {
    assert.ok(
      versionedImports.includes(dependency),
      `product-navigation module must fingerprint ${dependency}`,
    );
  }

  const planResponse = await fetch(`${baseUrl}/src/ui/product-navigation-plan.js?v=asset-test`);
  const planScript = await planResponse.text();
  assert.equal(planResponse.status, 200);
  assert.equal(planResponse.headers.get('content-type'), 'text/javascript; charset=utf-8');
  assert.match(planScript, /HOUSE_PRODUCT_NAVIGATION_AREAS/);
});

test('server returns the shared design-system stylesheet as raw CSS text', async t => {
  const baseUrl = await startIsolatedAssetServer(t);
  const response = await fetch(`${baseUrl}/src/ui/design-system.css?v=asset-test`);

  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.equal(await response.text(), designSystemCss,
    'the served stylesheet must match the source file, not a JSON-encoded string');
});
