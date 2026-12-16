import { createHash } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,254}$/;
const DIGEST_PATTERN = /^sha256:([0-9a-f]{64})$/i;
const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_BLOB_BYTES = 256 * 1024 * 1024 * 1024;
const MAX_TOTAL_BYTES = 512 * 1024 * 1024 * 1024;
const MAX_BLOBS = 512;
const MAX_MANIFEST_DEPTH = 8;

function assertSafeModelName(value) {
  const model = typeof value === 'string' ? value.trim() : '';
  if (!MODEL_NAME_PATTERN.test(model) ||
      model.split('/').some(part => !part || part === '.' || part === '..') ||
      model.includes('\\') || model.includes('..')) {
    const error = new TypeError('Enter an exact installed Ollama model name, such as qwen3:4b.');
    error.code = 'INVALID_MODEL_NAME';
    throw error;
  }
  return model;
}

function parseOllamaModelName(value) {
  const model = assertSafeModelName(value);
  const lastSlash = model.lastIndexOf('/');
  const lastColon = model.lastIndexOf(':');
  const tagIndex = lastColon > lastSlash ? lastColon : -1;
  const tag = tagIndex >= 0 ? model.slice(tagIndex + 1) : 'latest';
  const nameWithoutTag = tagIndex >= 0 ? model.slice(0, tagIndex) : model;
  const parts = nameWithoutTag.split('/');

  let host = 'registry.ollama.ai';
  let namespace = 'library';
  let name;
  if (parts.length === 1) {
    [name] = parts;
  } else if (parts.length === 2) {
    [namespace, name] = parts;
  } else if (parts.length === 3) {
    [host, namespace, name] = parts;
  } else {
    const error = new TypeError('Model name must use model, namespace/model, or registry/namespace/model form.');
    error.code = 'INVALID_MODEL_NAME';
    throw error;
  }

  const validSegment = segment => /^[A-Za-z0-9][A-Za-z0-9._-]{0,349}$/.test(segment) &&
    segment !== '.' && segment !== '..' && !segment.includes('..');
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,349}$/.test(host) ||
      !validSegment(namespace) || !validSegment(name) || !validSegment(tag)) {
    const error = new TypeError('Model name contains an unsupported registry, namespace, model, or tag.');
    error.code = 'INVALID_MODEL_NAME';
    throw error;
  }

  return { model, host, namespace, name, tag };
}

function manifestPathCandidates(parsed) {
  const { host, namespace, name, tag } = parsed;
  const publicHost = host.toLowerCase() === 'registry.ollama.ai' || host.toLowerCase() === 'ollama.com';
  const legacyHosts = publicHost ? ['registry.ollama.ai', 'ollama.com'] : [host];
  const v2Hosts = publicHost ? ['ollama.com'] : [host.replaceAll(':', '%3A')];
  const paths = [];

  for (const candidateHost of v2Hosts) {
    paths.push(join('manifests-v2', candidateHost, namespace, name, tag));
  }
  for (const candidateHost of legacyHosts) {
    paths.push(join('manifests', candidateHost, namespace, name, tag));
  }
  return [...new Set(paths)];
}

async function resolveRegularFile(storeRoot, relativePath) {
  const candidate = resolve(storeRoot, relativePath);
  if (candidate === storeRoot || !candidate.startsWith(storeRoot + sep)) {
    throw new Error('Model store path escaped its root.');
  }
  const actual = await realpath(candidate);
  if (actual === storeRoot || !actual.startsWith(storeRoot + sep)) {
    throw new Error('Model store symlink resolves outside its root.');
  }
  const info = await stat(actual);
  if (!info.isFile()) throw new Error('Model store entry is not a regular file.');
  return { path: actual, info };
}

function normalizeDigest(value) {
  if (typeof value !== 'string') throw new Error('Model manifest contains a missing blob digest.');
  const match = DIGEST_PATTERN.exec(value.toLowerCase());
  if (!match) throw new Error('Model manifest contains an unsupported blob digest.');
  return 'sha256:' + match[1];
}

export async function resolveModelTransferBlob(modelsDirectory, digestValue) {
  const digest = normalizeDigest(digestValue);
  const modelsRoot = await realpath(resolve(modelsDirectory));
  const hex = digest.slice('sha256:'.length);
  const relativePath = join('blobs', 'sha256-' + hex);
  const file = await resolveRegularFile(modelsRoot, relativePath);
  if (file.info.size < 1 || file.info.size > MAX_BLOB_BYTES) throw new Error('Model blob exceeds the transfer size limit.');
  return {
    path: file.path,
    digest,
    size_bytes: file.info.size,
  };
}

export async function createModelTransferPlan(modelsDirectory, modelName) {
  const parsed = parseOllamaModelName(modelName);
  const modelsRoot = await realpath(resolve(modelsDirectory));
  let manifestPath = null;
  let manifestFile = null;
  for (const candidate of manifestPathCandidates(parsed)) {
    try {
      manifestFile = await resolveRegularFile(modelsRoot, candidate);
      manifestPath = candidate.split(sep).join('/');
      break;
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        // A malformed or escaping candidate is not a reason to inspect a
        // different path that could name another file.
        if (error?.code === 'ELOOP') continue;
      }
    }
  }
  if (!manifestFile) {
    const error = new Error('That model is not installed in the House-managed model store.');
    error.code = 'MODEL_NOT_INSTALLED';
    throw error;
  }
  if (manifestFile.info.size < 1 || manifestFile.info.size > MAX_MANIFEST_BYTES) {
    throw new Error('Model manifest has an unsupported size.');
  }

  const manifestBytes = await readFile(manifestFile.path);
  let manifest;
  try {
    manifest = JSON.parse(manifestBytes.toString('utf8'));
  } catch {
    throw new Error('House model store contains an invalid model manifest.');
  }

  const blobs = new Map();
  const addBlob = async (descriptor, { allowMissingSize = false } = {}) => {
    const digest = normalizeDigest(descriptor?.digest);
    const expectedSize = descriptor?.size;
    if (expectedSize === undefined && !allowMissingSize) {
      throw new Error('Model manifest contains a blob without a declared size.');
    }
    if (expectedSize !== undefined &&
        (!Number.isSafeInteger(expectedSize) || expectedSize < 1 || expectedSize > MAX_BLOB_BYTES)) {
      throw new Error('Model manifest contains an invalid blob size.');
    }
    const existing = blobs.get(digest);
    if (existing) {
      if (expectedSize !== undefined && existing.size_bytes !== expectedSize) {
        throw new Error('Model manifest lists conflicting sizes for the same blob.');
      }
      return existing;
    }
    if (blobs.size >= MAX_BLOBS) throw new Error('Model manifest contains too many blobs for one transfer.');
    const blob = await resolveModelTransferBlob(modelsRoot, digest);
    if (expectedSize !== undefined && blob.size_bytes !== expectedSize) {
      throw new Error('Model blob size does not match its manifest descriptor: ' + digest);
    }
    const record = { digest, size_bytes: blob.size_bytes };
    blobs.set(digest, record);
    return record;
  };

  const visitedManifests = new Set();
  const collectManifest = async (value, depth) => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || depth > MAX_MANIFEST_DEPTH) {
      throw new Error('Model manifest contains an invalid or excessively nested manifest list.');
    }
    const identity = JSON.stringify(value);
    if (visitedManifests.has(identity)) return;
    visitedManifests.add(identity);

    if (value.config?.digest) await addBlob(value.config);
    if (Array.isArray(value.layers)) {
      for (const layer of value.layers) {
        if (layer?.digest) await addBlob(layer);
      }
    }

    if (!Array.isArray(value.manifests)) return;
    for (const child of value.manifests) {
      if (child && typeof child === 'object' &&
          (child.config?.digest || (Array.isArray(child.layers) && child.layers.length))) {
        await collectManifest(child, depth + 1);
        continue;
      }
      if (!child?.digest) continue;
      const blob = await addBlob(child, { allowMissingSize: true });
      const childPath = await resolveModelTransferBlob(modelsRoot, blob.digest);
      const childBytes = await readFile(childPath.path);
      let childManifest;
      try {
        childManifest = JSON.parse(childBytes.toString('utf8'));
      } catch {
        throw new Error('Model manifest list references an invalid child manifest: ' + blob.digest);
      }
      await collectManifest(childManifest, depth + 1);
    }
  };

  await collectManifest(manifest, 0);
  const blobList = [...blobs.values()].sort((left, right) => left.digest.localeCompare(right.digest));
  const totalBytes = blobList.reduce((total, blob) => total + blob.size_bytes, 0);
  if (!Number.isSafeInteger(totalBytes) || totalBytes > MAX_TOTAL_BYTES) {
    throw new Error('Selected model exceeds the Model Space transfer size limit.');
  }

  return Object.freeze({
    success: true,
    model: parsed.model,
    manifest_path: manifestPath,
    manifest_sha256: createHash('sha256').update(manifestBytes).digest('hex'),
    manifest_size_bytes: manifestBytes.length,
    manifest_content_base64: manifestBytes.toString('base64'),
    blobs: Object.freeze(blobList),
    total_bytes: totalBytes,
  });
}
