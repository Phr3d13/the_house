import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { HouseServer } from '../src/server.js';

function requestStream(url = '/api/v1/conversations/conversation/messages') {
  const request = new PassThrough();
  request.method = 'POST';
  request.url = url;
  return request;
}

test('request body parser preserves UTF-8 characters split across network chunks', async () => {
  const server = new HouseServer({ ollamaDbCatalogAutoRefresh: false });
  const request = requestStream();
  const parsed = server.readRequestBody(request);
  request.write(Buffer.from('{"content":"caf'));
  request.write(Buffer.from([0xc3]));
  request.write(Buffer.from([0xa9]));
  request.end(Buffer.from('"}'));
  assert.deepEqual(await parsed, { content: 'café' });
});

test('request body parser rejects invalid UTF-8 instead of replacing bytes', async () => {
  const server = new HouseServer({ ollamaDbCatalogAutoRefresh: false });
  const request = requestStream();
  const parsed = server.readRequestBody(request);
  request.end(Buffer.from([0x7b, 0x22, 0x78, 0x22, 0x3a, 0x22, 0xc3, 0x28, 0x22, 0x7d]));
  await assert.rejects(parsed, error =>
    error.statusCode === 400 && /valid UTF-8 JSON/.test(error.message),
  );
});

test('request body parser settles when the client aborts during upload', async () => {
  const server = new HouseServer({ ollamaDbCatalogAutoRefresh: false });
  const request = requestStream();
  const parsed = server.readRequestBody(request);
  request.write(Buffer.from('{"content":"partial'));
  request.emit('aborted');
  await assert.rejects(parsed, error => error.code === 'request_body_aborted');
  request.destroy();
});
