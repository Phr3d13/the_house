import test from 'node:test'; import assert from 'node:assert/strict'; import { readFile } from 'node:fs/promises';
const src=new URL('../src/',import.meta.url);
test('House Core uses only its native runtime and House-owned turn execution',async()=>{
 const server=await readFile(new URL('server.js',src),'utf8');
 const api=await readFile(new URL('api/v1.js',src),'utf8');
 const factory=await readFile(new URL('runtime/default-adapter.js',src),'utf8');
 const runtime=await readFile(new URL('runtime/house-text-runtime.js',src),'utf8');
 const pkg=JSON.parse(await readFile(new URL('../package.json',import.meta.url),'utf8'));
 assert.match(server,/createDefaultRuntimeAdapter/);
 assert.doesNotMatch(server+api+factory+runtime,/@letta-ai|LettaRuntime|letta server|generateResponse|resumeResident\([^)]*agent/i);
 assert.match(factory,/HouseTextResidentRuntime/);
 assert.match(runtime,/adapterId = ['"]house-text['"]/);
 assert.deepEqual(Object.keys(pkg.dependencies).sort(),['undici','uuid','zod']);
 await assert.rejects(readFile(new URL('runtime/index.js',src)),{code:'ENOENT'});
 await assert.rejects(readFile(new URL('runtime/processManager.js',src)),{code:'ENOENT'});
});
