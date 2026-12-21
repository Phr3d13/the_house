import { createHash } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import {
  RESIDENT_STATE_EXPORT_COLLECTIONS,
  RESIDENT_STATE_FORMAT,
  RESIDENT_STATE_FORMAT_VERSION,
} from './resident-state-contract.js';

const MAX_PACKAGE_BYTES = 2 *  1024 * 1024 * 1024;
const MAX_ENTRIES = 65_535;
const SHA256 = /^[a-f0-9]{64}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const crcTable = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  crcTable[n] = c >>> 0;
}

export class ResidentExportPackageError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ResidentExportPackageError';
    this.code = code;
  }
}
function fail(code, message) { throw new ResidentExportPackageError(code, message); }
function crc32(bytes) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}
function sha256(bytes) { return createHash('sha256').update(bytes).digest('hex'); }
function u16(value) { const b = Buffer.alloc(2); b.writeUInt16LE(value); return b; }
function u32(value) { const b = Buffer.alloc(4); b.writeUInt32LE(value >>> 0); return b; }
function safeManifest(manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) ||
      manifest.format !== RESIDENT_STATE_FORMAT ||
      manifest.format_version !== RESIDENT_STATE_FORMAT_VERSION ||
      manifest.artifact_kind !== 'resident_export' ||
      typeof manifest.artifact_id !== 'string' || !manifest.artifact_id ||
      !Array.isArray(manifest.residents) || manifest.residents.length < 1 || manifest.residents.length > 1000 ||
      !manifest.collections || typeof manifest.collections !== 'object' || Array.isArray(manifest.collections) ||
      !Array.isArray(manifest.assets)) {
    fail('INVALID_MANIFEST', 'The resident export manifest is missing required fields or uses an unsupported format.');
  }
  const expectedGroups = Object.keys(RESIDENT_STATE_EXPORT_COLLECTIONS).sort();
  if (Object.keys(manifest.collections).sort().join('\0') !== expectedGroups.join('\0')) {
    fail('INVALID_COLLECTIONS', 'The manifest contains an unexpected resident collection set.');
  }
  for (const [group, tables] of Object.entries(RESIDENT_STATE_EXPORT_COLLECTIONS)) {
    const actual = manifest.collections[group];
    if (!actual || typeof actual !== 'object' || Array.isArray(actual) ||
        Object.keys(actual).sort().join('\0') !== [...tables].sort().join('\0')) {
      fail('INVALID_COLLECTIONS', 'The manifest collection "' + group + '" does not match the portability contract.');
    }
    for (const table of tables) {
      if (!Array.isArray(actual[table]) || actual[table].some(row => !row || typeof row !== 'object' || Array.isArray(row))) {
        fail('INVALID_COLLECTIONS', 'The manifest table "' + table + '" must contain an array of records.');
      }
    }
  }
  if (manifest.assets.length > MAX_ENTRIES - 1) fail('PACKAGE_TOO_MANY_ENTRIES', 'The manifest declares too many assets.');
  const seen = new Set();
  for (const asset of manifest.assets) {
    if (!asset || !SHA256.test(asset.sha256) || !Number.isSafeInteger(asset.byte_size) || asset.byte_size < 0 || seen.has(asset.sha256)) {
      fail('INVALID_ASSET_MANIFEST', 'The manifest contains an invalid or duplicate asset entry.');
    }
    seen.add(asset.sha256);
  }
  return manifest;
}
function validatePayload(exportResult) {
  const manifest = safeManifest(exportResult?.manifest);
  const inputAssets = exportResult?.assets;
  if (!inputAssets || typeof inputAssets !== 'object' || Array.isArray(inputAssets)) {
    fail('INVALID_ASSETS', 'The export result must include a SHA-256 asset map.');
  }
  const expected = new Set(manifest.assets.map(asset => asset.sha256));
  const actual = Object.keys(inputAssets);
  if (actual.length !== expected.size || actual.some(hash => !expected.has(hash))) {
    fail('ASSET_SET_MISMATCH', 'The supplied asset files do not match the manifest.');
  }
  let total = 0;
  const assets = new Map();
  for (const item of manifest.assets) {
    const bytes = Buffer.isBuffer(inputAssets[item.sha256]) ? inputAssets[item.sha256] : Buffer.from(inputAssets[item.sha256] ?? []);
    total += bytes.length;
    if (total > MAX_PACKAGE_BYTES || bytes.length !== item.byte_size || sha256(bytes) !== item.sha256) {
      fail('ASSET_INTEGRITY_FAILED', 'An asset has an invalid size or SHA-256 digest.');
    }
    assets.set(item.sha256, bytes);
  }
  const attachments = manifest.collections.conversations.conversation_message_attachments;
  const referenced = new Set();
  for (const attachment of attachments) {
    if (!SHA256.test(attachment.sha256) || !expected.has(attachment.sha256) ||
        !Number.isSafeInteger(attachment.byte_size) || attachment.byte_size < 0) {
      fail('INVALID_ATTACHMENT_REFERENCE', 'An attachment references an asset missing from the manifest.');
    }
    const meta = manifest.assets.find(asset => asset.sha256 === attachment.sha256);
    if (meta.byte_size !== attachment.byte_size) fail('INVALID_ATTACHMENT_REFERENCE', 'An attachment size does not match its asset metadata.');
    referenced.add(attachment.sha256);
  }
  if (referenced.size !== expected.size) fail('UNREFERENCED_ASSET', 'The manifest contains an asset that no attachment references.');
  return { manifest, assets };
}
function zipEntry(name, bytes) {
  const filename = encoder.encode(name);
  if (filename.length > 0xffff) fail('INVALID_ENTRY_NAME', 'A package entry name is too long.');
  const crc = crc32(bytes);
  const local = Buffer.concat([
    u32(0x04034b50), u16(20), u16(0x0800), u16(0), u16(0), u16(0x0021),
    u32(crc), u32(bytes.length), u32(bytes.length), u16(filename.length), u16(0),
    Buffer.from(filename), bytes,
  ]);
  const central = Buffer.concat([
    u32(0x02014b50), u16(0x031e), u16(20), u16(0x0800), u16(0), u16(0), u16(0x0021),
    u32(crc), u32(bytes.length), u32(bytes.length), u16(filename.length), u16(0),
    u16(0), u16(0), u16(0), u32(0), u32(0), Buffer.from(filename),
  ]);
  return { local, central };
}

/** Create a standards-compliant, uncompressed ZIP resident package. */
export function buildResidentExportPackage(exportResult) {
  const { manifest, assets } = validatePayload(exportResult);
  const entries = [{ name: 'manifest.json', bytes: Buffer.from(JSON.stringify(manifest), 'utf8') }];
  for (const [digest, bytes] of [...assets].sort(([a], [b]) => a.localeCompare(b))) {
    entries.push({ name: 'assets/' + digest, bytes });
  }
  if (entries.length > MAX_ENTRIES) fail('PACKAGE_TOO_MANY_ENTRIES', 'The resident package contains too many files.');
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const entry of entries) {
    const encoded = zipEntry(entry.name, entry.bytes);
    centrals.push(Buffer.concat([encoded.central.subarray(0, 42), u32(offset), encoded.central.subarray(46)]));
    locals.push(encoded.local);
    offset += encoded.local.length;
    if (offset > MAX_PACKAGE_BYTES) fail('PACKAGE_TOO_LARGE', 'The resident package exceeds the 2 GiB limit.');
  }
  const centralDirectory = Buffer.concat(centrals);
  const end = Buffer.concat([
    u32(0x06054b50), u16(0), u16(0), u16(entries.length), u16(entries.length),
    u32(centralDirectory.length), u32(offset), u16(0),
  ]);
  const packageBytes = Buffer.concat([...locals, centralDirectory, end]);
  if (packageBytes.length > MAX_PACKAGE_BYTES) fail('PACKAGE_TOO_LARGE', 'The resident package exceeds the 2 GiB limit.');
  return { package_bytes: packageBytes, package_sha256: sha256(packageBytes), byte_size: packageBytes.length };
}

function readZip(bytes) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes ?? []);
  if (bytes.length < 22 || bytes.length > MAX_PACKAGE_BYTES) fail('INVALID_PACKAGE_SIZE', 'The package is empty, truncated, or exceeds the 2 GiB limit.');
  const min = Math.max(0, bytes.length - 65_557);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= min; i--) if (bytes.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) fail('INVALID_ZIP', 'The package has no ZIP end-of-directory record.');
  const disk = bytes.readUInt16LE(eocd + 4);
  const centralDisk = bytes.readUInt16LE(eocd + 6);
  const diskCount = bytes.readUInt16LE(eocd + 8);
  const count = bytes.readUInt16LE(eocd + 10);
  const centralSize = bytes.readUInt32LE(eocd + 12);
  const centralOffset = bytes.readUInt32LE(eocd + 16);
  const commentLength = bytes.readUInt16LE(eocd + 20);
  if (disk || centralDisk || diskCount !== count || count < 1 || count > MAX_ENTRIES ||
      centralOffset + centralSize !== eocd || eocd + 22 + commentLength !== bytes.length) {
    fail('UNSUPPORTED_ZIP_LAYOUT', 'Multi-disk, ZIP64, trailing-data, or malformed ZIP packages are not supported.');
  }
  const files = new Map();
  const occupiedRanges = [];
  let expandedBytes = 0;
  let cursor = centralOffset;
  for (let index = 0; index < count; index++) {
    if (cursor + 46 > eocd || bytes.readUInt32LE(cursor) !== 0x02014b50) fail('INVALID_ZIP', 'The ZIP central directory is malformed.');
    const flags = bytes.readUInt16LE(cursor + 8);
    const method = bytes.readUInt16LE(cursor + 10);
    const crc = bytes.readUInt32LE(cursor + 16);
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const size = bytes.readUInt32LE(cursor + 24);
    const nameLength = bytes.readUInt16LE(cursor + 28);
    const extraLength = bytes.readUInt16LE(cursor + 30);
    const comment = bytes.readUInt16LE(cursor + 32);
    const startDisk = bytes.readUInt16LE(cursor + 34);
    const localOffset = bytes.readUInt32LE(cursor + 42);
    const end = cursor + 46 + nameLength + extraLength + comment;
    if (end > eocd || startDisk || (flags & ~0x0800) || ![0, 8].includes(method) ||
        compressedSize === 0xffffffff || size === 0xffffffff || localOffset === 0xffffffff) {
      fail('UNSUPPORTED_ZIP_ENTRY', 'The ZIP contains encrypted, multi-disk, ZIP64, or unsupported entries.');
    }
    let name;
    try { name = decoder.decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength)); }
    catch { fail('INVALID_ENTRY_NAME', 'A ZIP entry name is not valid UTF-8.'); }
    if (name !== 'manifest.json' && !/^assets\/[a-f0-9]{64}$/.test(name)) fail('UNEXPECTED_PACKAGE_PATH', 'The ZIP contains an unexpected path: ' + name);
    if (files.has(name)) fail('DUPLICATE_PACKAGE_PATH', 'The ZIP contains duplicate paths.');
    if (size > MAX_PACKAGE_BYTES || compressedSize > MAX_PACKAGE_BYTES ||
        localOffset + 30 > centralOffset || bytes.readUInt32LE(localOffset) !== 0x04034b50) {
      fail('INVALID_ZIP_ENTRY', 'A ZIP entry has invalid bounds or a malformed local header.');
    }
    const localFlags = bytes.readUInt16LE(localOffset + 6);
    const localMethod = bytes.readUInt16LE(localOffset + 8);
    const localCrc = bytes.readUInt32LE(localOffset + 14);
    const localCompressedSize = bytes.readUInt32LE(localOffset + 18);
    const localSize = bytes.readUInt32LE(localOffset + 22);
    const localNameLength = bytes.readUInt16LE(localOffset + 26);
    const localExtraLength = bytes.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLength + localExtraLength;
    if (localFlags !== flags || localMethod !== method || localCrc !== crc ||
        localCompressedSize !== compressedSize || localSize !== size) {
      fail('INVALID_ZIP_ENTRY', 'The ZIP local and central entry metadata do not match.');
    }
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > centralOffset || dataStart > dataEnd) fail('INVALID_ZIP_ENTRY', 'A ZIP entry extends outside the file data region.');
    let localName;
    try { localName = decoder.decode(bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength)); }
    catch { fail('INVALID_ENTRY_NAME', 'A ZIP local entry name is not valid UTF-8.'); }
    if (localName !== name) fail('INVALID_ZIP_ENTRY', 'The ZIP local and central entry names do not match.');
    if (occupiedRanges.some(([start, end]) => localOffset < end && dataEnd > start)) {
      fail('OVERLAPPING_ZIP_ENTRIES', 'ZIP entries overlap in the package data region.');
    }
    occupiedRanges.push([localOffset, dataEnd]);
    expandedBytes += size;
    if (expandedBytes > MAX_PACKAGE_BYTES) fail('PACKAGE_EXPANSION_LIMIT', 'The expanded ZIP contents exceed the 2 GiB limit.');
    const compressed = bytes.subarray(dataStart, dataEnd);
    let data;
    try { data = method === 0 ? Buffer.from(compressed) : inflateRawSync(compressed, { maxOutputLength: MAX_PACKAGE_BYTES }); }
    catch { fail('INVALID_COMPRESSED_ENTRY', 'A ZIP entry could not be safely decompressed.'); }
    if (data.length !== size || crc32(data) !== crc) fail('ZIP_ENTRY_INTEGRITY_FAILED', 'A ZIP entry failed its size or CRC check.');
    files.set(name, data);
    cursor = end;
  }
  if (cursor !== eocd) fail('INVALID_ZIP', 'The ZIP central directory has unexpected trailing records.');
  return files;
}

/** Verify archive structure, manifest contract, and every content-addressed asset. */
export function readResidentExportPackage(packageBytes) {
  const files = readZip(packageBytes);
  if (!files.has('manifest.json')) fail('MISSING_MANIFEST', 'The package does not contain manifest.json.');
  let manifest;
  try { manifest = JSON.parse(decoder.decode(files.get('manifest.json'))); }
  catch { fail('INVALID_MANIFEST_JSON', 'The package manifest is not valid UTF-8 JSON.'); }
  safeManifest(manifest);
  const assets = {};
  for (const asset of manifest.assets) {
    const path = 'assets/' + asset.sha256;
    if (!files.has(path)) fail('MISSING_ASSET', 'The package is missing asset ' + asset.sha256 + '.');
    assets[asset.sha256] = files.get(path);
  }
  if (files.size !== manifest.assets.length + 1) fail('UNEXPECTED_PACKAGE_ENTRY', 'The package contains files not declared by its manifest.');
  const validated = validatePayload({ manifest, assets });
  return { manifest: validated.manifest, assets: validated.assets, package_sha256: sha256(Buffer.from(packageBytes)) };
}
