/**
 * Read-only, evidence-based Ollama model-store triage.
 *
 * The scan never opens large blob contents or writes into the store. It reads
 * small manifests, filesystem metadata, House's persisted pull-job history,
 * and bounded tails of House's rotating logs. All filesystem targets are
 * supplied by trusted server configuration; resident arguments cannot choose
 * paths, commands, or file filters.
 */
import {
  lstat,
  open,
  opendir,
  readFile,
  realpath,
} from 'node:fs/promises';
import path from 'node:path';

const DEFAULT_MAX_MANIFESTS = 10_000;
const DEFAULT_MAX_ENTRIES = 100_000;
const MAX_MANIFEST_BYTES = 1024 * 1024;
const MAX_LOG_BYTES = 512 * 1024;
const MAX_EVIDENCE_LINES = 60;
const MAX_PARTIAL_SIDECAR_BYTES = 64 * 1024;
const MAX_PARTIAL_SIDECARS_TO_READ = 10_000;
const MAX_PARTIAL_METADATA_BYTES = 16 * 1024 * 1024;
const LOG_FILES = Object.freeze([
  'inference.log', 'inference.log.1', 'inference.log.2', 'inference.log.3', 'inference.log.4',
  'house.log', 'house.log.1', 'house.log.2', 'house.log.3', 'house.log.4',
]);

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function digestParts(value) {
  if (typeof value !== 'string') return null;
  const match = value.match(/^sha256:([a-f0-9]{64})$/i);
  return match ? { algorithm: 'sha256', hex: match[1].toLowerCase() } : null;
}

async function inspectDirectory(directoryPath) {
  if (typeof directoryPath !== 'string' || !directoryPath.trim()) {
    return { available: false, reason: 'not_configured', path: null };
  }
  try {
    const link = await lstat(directoryPath);
    if (link.isSymbolicLink()) return { available: false, reason: 'symlink_not_followed', path: directoryPath };
    if (!link.isDirectory()) return { available: false, reason: 'not_a_directory', path: directoryPath };
    const resolved = await realpath(directoryPath);
    const resolvedStat = await lstat(resolved);
    if (resolvedStat.isSymbolicLink() || !resolvedStat.isDirectory()) {
      return { available: false, reason: 'not_a_regular_directory', path: directoryPath };
    }
    return { available: true, path: resolved };
  } catch (error) {
    return {
      available: false,
      reason: error.code === 'ENOENT' ? 'directory_not_found' :
        error.code === 'EACCES' ? 'permission_denied' : 'directory_unavailable',
      path: directoryPath,
    };
  }
}

async function inspectPartialGroups(directoryPath, files) {
  const groups = new Map();
  let sidecarsRead = 0;
  let sidecarBytesRead = 0;
  for (const [name, metadata] of files) {
    const base = name.match(/^sha256[-:]([a-f0-9]{64})-partial$/i);
    const sidecar = name.match(/^sha256[-:]([a-f0-9]{64})-partial-([0-9]+)$/i);
    if (!base && !sidecar) continue;
    const hex = (base || sidecar)[1].toLowerCase();
    let group = groups.get(hex);
    if (!group) {
      group = {
        digest: 'sha256:' + hex,
        canonical_blob_name: 'sha256-' + hex,
        sparse_partial_file: null,
        sidecars: [],
        parts: [],
      };
      groups.set(hex, group);
    }
    if (base) group.sparse_partial_file = { name, ...metadata };
    else group.sidecars.push({ name, number_from_filename: Number(sidecar[2]), ...metadata });
  }

  for (const group of groups.values()) {
    let malformedSidecarCount = 0;
    let metadataTruncated = false;
    const parsed = [];
    for (const sidecar of group.sidecars) {
      if (sidecarsRead >= MAX_PARTIAL_SIDECARS_TO_READ ||
          sidecarBytesRead + sidecar.size_bytes > MAX_PARTIAL_METADATA_BYTES) {
        metadataTruncated = true;
        continue;
      }
      sidecarsRead += 1;
      sidecarBytesRead += sidecar.size_bytes;
      if (sidecar.size_bytes > MAX_PARTIAL_SIDECAR_BYTES) {
        malformedSidecarCount += 1;
        continue;
      }
      try {
        const value = JSON.parse(await readFile(path.join(directoryPath, sidecar.name), 'utf8'));
        if (!isRecord(value) ||
            !Number.isSafeInteger(value.N) ||
            !Number.isSafeInteger(value.Offset) ||
            !Number.isSafeInteger(value.Size) ||
            !Number.isSafeInteger(value.Completed) ||
            value.N < 0 || value.Offset < 0 || value.Size <= 0 ||
            value.Completed < 0 || value.Completed > value.Size ||
            value.N !== sidecar.number_from_filename) {
          malformedSidecarCount += 1;
          continue;
        }
        parsed.push({
          name: sidecar.name,
          part_number: value.N,
          offset_bytes: value.Offset,
          part_size_bytes: value.Size,
          completed_bytes: value.Completed,
          sidecar_size_bytes: sidecar.size_bytes,
          modified_at: sidecar.modified_at,
        });
      } catch {
        malformedSidecarCount += 1;
      }
    }

    parsed.sort((a, b) => a.offset_bytes - b.offset_bytes || a.part_number - b.part_number);
    let expectedOffset = 0;
    let contiguous = parsed.length > 0;
    for (let index = 0; index < parsed.length; index += 1) {
      const part = parsed[index];
      if (part.part_number !== index || part.offset_bytes !== expectedOffset) contiguous = false;
      expectedOffset = part.offset_bytes + part.part_size_bytes;
    }
    const sparseSize = group.sparse_partial_file?.size_bytes ?? null;
    group.parts = parsed;
    group.part_count = parsed.length;
    group.completed_bytes = parsed.reduce((sum, part) => sum + part.completed_bytes, 0);
    group.declared_total_bytes = parsed.reduce((sum, part) => sum + part.part_size_bytes, 0);
    group.sparse_partial_size_bytes = sparseSize;
    group.malformed_sidecar_count = malformedSidecarCount;
    group.metadata_scan_truncated = metadataTruncated;
    group.latest_modified_at = [
      group.sparse_partial_file?.modified_at,
      ...group.sidecars.map(part => part.modified_at),
    ].filter(Boolean).sort().at(-1) || null;
    group.local_state_status = metadataTruncated
      ? 'partial_metadata_scan_truncated'
      : malformedSidecarCount > 0 || parsed.length !== group.sidecars.length
        ? 'malformed_sidecar_metadata'
        : !group.sparse_partial_file ? 'missing_sparse_partial_file'
          : parsed.length === 0 ? 'missing_part_metadata'
            : !contiguous || expectedOffset !== sparseSize ? 'inconsistent_partition_metadata'
              : 'structurally_consistent_candidate';
    group.note = 'Local metadata shape only. Ollama performs an additional registry HEAD and range-state validation before it resumes.';
  }
  return groups;
}

async function scanBlobs(blobsDirectory, maxEntries) {
  const directory = await inspectDirectory(blobsDirectory);
  if (!directory.available) return {
    available: false, reason: directory.reason, path: directory.path,
    files: new Map(), partial_groups: new Map(), entries_scanned: 0, truncated: false,
  };

  const files = new Map();
  let entriesScanned = 0;
  let truncated = false;
  let totalBytes = 0;
  let zeroByteFiles = 0;
  const handle = await opendir(directory.path);
  for await (const entry of handle) {
    entriesScanned += 1;
    if (entriesScanned > maxEntries) {
      truncated = true;
      break;
    }
    if (!entry.isFile()) continue;
    try {
      const stat = await lstat(path.join(directory.path, entry.name));
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      files.set(entry.name, {
        size_bytes: stat.size,
        modified_at: stat.mtime.toISOString(),
      });
      totalBytes += stat.size;
      if (stat.size === 0) zeroByteFiles += 1;
    } catch {
      // A file may disappear while the read-only inventory is running.
    }
  }
  const partialGroups = await inspectPartialGroups(directory.path, files);
  return {
    available: true,
    path: directory.path,
    files,
    partial_groups: partialGroups,
    entries_scanned: entriesScanned,
    file_count: files.size,
    total_bytes: totalBytes,
    zero_byte_files: zeroByteFiles,
    truncated,
  };
}

async function scanManifests(manifestsDirectory, blobFiles, partialGroups = new Map(), options = {}) {
  const directory = await inspectDirectory(manifestsDirectory);
  if (!directory.available) return {
    available: false, reason: directory.reason, path: directory.path,
    manifest_count: 0, entries_scanned: 0, truncated: false,
    invalid_manifests: [], missing_blobs: [], size_mismatches: [],
    legacy_blob_names: [], partial_groups: [], manifests: [],
  };

  const maxManifests = options.maxManifests ?? DEFAULT_MAX_MANIFESTS;
  const maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
  const pending = [{ absolute: directory.path, relative: '' }];
  const invalidManifests = [];
  const missingBlobs = [];
  const sizeMismatches = [];
  const legacyBlobNames = [];
  const manifests = [];
  const referencedCanonical = new Set();
  const referencedLegacy = new Set();
  let entriesScanned = 0;
  let manifestCount = 0;
  let referencesScanned = 0;
  let invalidManifestCount = 0;
  let missingBlobReferenceCount = 0;
  let sizeMismatchCount = 0;
  let legacyBlobReferenceCount = 0;
  let truncated = false;

  while (pending.length) {
    const current = pending.pop();
    let handle;
    try {
      handle = await opendir(current.absolute);
    } catch {
      continue;
    }
    for await (const entry of handle) {
      entriesScanned += 1;
      if (entriesScanned > maxEntries || manifestCount >= maxManifests) {
        truncated = true;
        break;
      }
      if (entry.isSymbolicLink()) continue;
      const absolute = path.join(current.absolute, entry.name);
      const relative = current.relative ? current.relative + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        pending.push({ absolute, relative });
        continue;
      }
      if (!entry.isFile()) continue;

      manifestCount += 1;
      let stat;
      try {
        stat = await lstat(absolute);
      } catch {
        continue;
      }
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const manifest = {
        path: relative,
        size_bytes: stat.size,
        modified_at: stat.mtime.toISOString(),
        reference_count: 0,
        missing_blob_count: 0,
        size_mismatch_count: 0,
        legacy_blob_count: 0,
        valid: false,
      };
      if (stat.size > MAX_MANIFEST_BYTES) {
        manifest.error = 'manifest_exceeds_1_mib';
        invalidManifestCount += 1;
        invalidManifests.push({ path: relative, reason: manifest.error, size_bytes: stat.size });
        manifests.push(manifest);
        continue;
      }

      let parsed;
      try {
        parsed = JSON.parse(await readFile(absolute, 'utf8'));
      } catch (error) {
        manifest.error = error instanceof SyntaxError ? 'invalid_json' :
          error.code === 'EACCES' ? 'permission_denied' : 'read_failed';
        invalidManifestCount += 1;
        invalidManifests.push({ path: relative, reason: manifest.error });
        manifests.push(manifest);
        continue;
      }

      const references = [];
      if (isRecord(parsed?.config)) references.push({ kind: 'config', ...parsed.config });
      if (Array.isArray(parsed?.layers)) {
        for (const layer of parsed.layers) {
          if (isRecord(layer)) references.push({ kind: 'layer', ...layer });
        }
      }
      manifest.reference_count = references.length;
      let manifestValid = true;
      for (const reference of references) {
        referencesScanned += 1;
        const digest = digestParts(reference.digest);
        if (!digest) {
          manifestValid = false;
          invalidManifestCount += 1;
          invalidManifests.push({
            path: relative,
            reason: 'unsupported_or_invalid_digest',
            digest: typeof reference.digest === 'string' ? reference.digest.slice(0, 120) : null,
          });
          continue;
        }
        const canonical = 'sha256-' + digest.hex;
        const legacy = 'sha256:' + digest.hex;
        referencedCanonical.add(canonical);
        const expectedSize = Number.isSafeInteger(reference.size) && reference.size >= 0
          ? reference.size : null;
        const canonicalStat = blobFiles.get(canonical);
        const legacyStat = blobFiles.get(legacy);

        if (!canonicalStat && legacyStat) {
          referencedLegacy.add(legacy);
          manifest.legacy_blob_count += 1;
          legacyBlobReferenceCount += 1;
          legacyBlobNames.push({ manifest: relative, digest: reference.digest, legacy_name: legacy });
          continue;
        }
        if (!canonicalStat) {
          manifestValid = false;
          manifest.missing_blob_count += 1;
          missingBlobReferenceCount += 1;
          missingBlobs.push({
            manifest: relative, kind: reference.kind,
            digest: reference.digest, expected_size_bytes: expectedSize,
            partial_download: partialGroups.get(digest.hex) ? {
              local_state_status: partialGroups.get(digest.hex).local_state_status,
              completed_bytes: partialGroups.get(digest.hex).completed_bytes,
              declared_total_bytes: partialGroups.get(digest.hex).declared_total_bytes,
            } : null,
          });
          continue;
        }
        if (expectedSize !== null && canonicalStat.size_bytes !== expectedSize) {
          manifestValid = false;
          manifest.size_mismatch_count += 1;
          sizeMismatchCount += 1;
          sizeMismatches.push({
            manifest: relative, kind: reference.kind, digest: reference.digest,
            expected_size_bytes: expectedSize, actual_size_bytes: canonicalStat.size_bytes,
          });
        }
      }
      manifest.valid = manifestValid;
      manifests.push(manifest);
    }
    if (truncated) break;
  }

  const referencedBlobNames = new Set([...referencedCanonical, ...referencedLegacy]);
  const partialArtifactNames = new Set();
  for (const group of partialGroups.values()) {
    if (group.sparse_partial_file?.name) partialArtifactNames.add(group.sparse_partial_file.name);
    for (const sidecar of group.sidecars) partialArtifactNames.add(sidecar.name);
  }
  const orphanBlobs = [];
  for (const [name, metadata] of blobFiles) {
    if (!partialArtifactNames.has(name) && !referencedBlobNames.has(name)) orphanBlobs.push({ name, ...metadata });
  }
  const legacyBlobCount = [...blobFiles.keys()].filter(name => /^sha256:[a-f0-9]{64}$/i.test(name)).length;
  return {
    available: true,
    path: directory.path,
    manifest_count: manifestCount,
    entries_scanned: entriesScanned,
    references_scanned: referencesScanned,
    truncated,
    invalid_manifest_count: invalidManifestCount,
    missing_blob_reference_count: missingBlobReferenceCount,
    size_mismatch_count: sizeMismatchCount,
    legacy_blob_reference_count: legacyBlobReferenceCount,
    invalid_manifests: invalidManifests.slice(0, 100),
    missing_blobs: missingBlobs.slice(0, 100),
    partial_groups: [...partialGroups.values()].slice(0, 100),
    size_mismatches: sizeMismatches.slice(0, 100),
    legacy_blob_names: legacyBlobNames.slice(0, 100),
    orphan_blob_count: orphanBlobs.length,
    orphan_blob_bytes: orphanBlobs.reduce((sum, item) => sum + item.size_bytes, 0),
    orphan_blob_samples: orphanBlobs.slice(0, 25),
    legacy_blob_count: legacyBlobCount,
    manifests: manifests.slice(0, 200),
  };
}

async function readPullHistory(historyPath) {
  if (typeof historyPath !== 'string' || !historyPath.trim()) {
    return { available: false, reason: 'not_configured', jobs: [] };
  }
  try {
    const stat = await lstat(historyPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { available: false, reason: 'not_a_regular_file', jobs: [] };
    }
    if (stat.size > 1024 * 1024) return { available: false, reason: 'history_file_too_large', jobs: [] };
    const state = JSON.parse(await readFile(historyPath, 'utf8'));
    if (!isRecord(state) || state.version !== 1 || !Array.isArray(state.jobs)) {
      return { available: false, reason: 'unsupported_format', jobs: [] };
    }
    const jobs = state.jobs.filter(job => isRecord(job) &&
      typeof job.model === 'string' && typeof job.status === 'string').slice(0, 10);
    return { available: true, jobs };
  } catch (error) {
    return {
      available: false,
      reason: error.code === 'ENOENT' ? 'not_found' :
        error instanceof SyntaxError ? 'invalid_json' :
          error.code === 'EACCES' ? 'permission_denied' : 'read_failed',
      jobs: [],
    };
  }
}

function redactLogLine(line) {
  return String(line || '')
    .replace(/\bhouse_(?:owner|user)_[A-Za-z0-9_-]{20,}\b/gi, '[REDACTED_HOUSE_KEY]')
    .replace(/\b(Authorization\s*:\s*Bearer\s+)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/\b((?:HOUSE_[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)|api[_-]?key|password|secret)\s*=\s*)[^\s,;]+/gi, '$1[REDACTED]')
    .replace(/(["']?(?:[A-Z0-9_]*(?:API_KEY|TOKEN|SECRET|PASSWORD)|authorization)["']?\s*:\s*["'])[^"']*(["'])/gi, '$1[REDACTED]$2')
    .slice(0, 1200);
}

async function readHouseLogEvidence(logDirectory) {
  if (typeof logDirectory !== 'string' || !logDirectory.trim()) {
    return { available: false, reason: 'not_configured', files_read: 0, evidence_lines: [] };
  }
  const directory = await inspectDirectory(logDirectory);
  if (!directory.available) return {
    available: false, reason: directory.reason, files_read: 0, evidence_lines: [],
  };

  const evidence = [];
  const filesRead = [];
  let bytesRead = 0;
  for (const fileName of LOG_FILES) {
    const absolute = path.join(directory.path, fileName);
    try {
      const stat = await lstat(absolute);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      const bytes = Math.min(stat.size, MAX_LOG_BYTES);
      const fileHandle = await open(absolute, 'r');
      let text;
      let actualBytesRead = 0;
      try {
        const buffer = Buffer.alloc(bytes);
        const result = await fileHandle.read(buffer, 0, bytes, Math.max(0, stat.size - bytes));
        actualBytesRead = result.bytesRead;
        text = buffer.subarray(0, result.bytesRead).toString('utf8');
      } finally {
        await fileHandle.close();
      }
      bytesRead += actualBytesRead;
      filesRead.push({ name: fileName, size_bytes: stat.size, bytes_read: actualBytesRead });
      for (const line of text.split(/\r?\n/)) {
        if (!line) continue;
        if (!/(startup stage|startup diagnostics|startup timed out|model manager|ollama pull|download stream|stream ended|client disconnect|connection reset|socket hang up|aborted|pulling manifest|downloading|part stalled|retrying|partial|cancel|abort|failed|error|digest mismatch|unexpected eof|no space left|permission denied|read-only file system|input\/output error|fix_blobs|prune_split_model|ordinary_pruning|manifest|rename)/i.test(line)) continue;
        if (evidence.length >= MAX_EVIDENCE_LINES) break;
        evidence.push({ file: fileName, line: redactLogLine(line) });
      }
    } catch {
      // Missing or unreadable rotated logs do not invalidate the rest of triage.
    }
    if (evidence.length >= MAX_EVIDENCE_LINES) break;
  }
  return {
    available: true,
    files_read: filesRead.length,
    bytes_read: bytesRead,
    files: filesRead,
    evidence_lines: evidence,
  };
}

function correlatePartialPullJobs(partialGroups, pullHistory) {
  for (const group of partialGroups.values()) {
    group.house_pull_jobs = pullHistory.jobs
      .filter(job => String(job.progress?.digest || '').toLowerCase() === group.digest)
      .map(job => ({
        model: job.model,
        status: job.status,
        created_at: job.created_at || null,
        finished_at: job.finished_at || null,
        progress_status: job.progress?.status || null,
        error: String(job.error || '').slice(0, 500) || null,
      }));
  }
}

function inferHypotheses(manifestScan, blobs, pullHistory, logEvidence) {
  const hypotheses = [];
  const stageLines = logEvidence.evidence_lines || [];
  const hasStage = stage => stageLines.some(item =>
    new RegExp('stage[=:]"?' + stage + '\\b', 'i').test(item.line) ||
    new RegExp('last_stage=' + stage + '\\b', 'i').test(item.line));
  const linesMatching = expression => stageLines.filter(item => expression.test(item.line));

  if (manifestScan.available && manifestScan.invalid_manifest_count > 0) {
    hypotheses.push({
      id: 'invalid_manifests',
      confidence: 'high',
      conclusion: 'One or more model manifests cannot be parsed or contain invalid blob digests.',
      evidence: manifestScan.invalid_manifests.slice(0, 12),
      interpretation: 'This is a concrete store-structure defect. It does not by itself prove that this defect caused the startup hang, but it warrants investigation before using the store.',
    });
  }
  if (manifestScan.available && manifestScan.missing_blob_reference_count > 0) {
    hypotheses.push({
      id: 'missing_manifest_blobs',
      confidence: 'high',
      conclusion: 'At least one manifest references a blob that is absent under both Ollama blob filename conventions.',
      evidence: manifestScan.missing_blobs.slice(0, 12),
      interpretation: 'This is a concrete manifest/blob inconsistency and can explain model loading or pull problems. It is stronger evidence than an orphan blob, which may be harmless.',
    });
  }
  if (manifestScan.available && manifestScan.size_mismatch_count > 0) {
    hypotheses.push({
      id: 'blob_size_mismatch',
      confidence: 'high',
      conclusion: 'At least one existing blob has a different size from the size recorded in its manifest.',
      evidence: manifestScan.size_mismatches.slice(0, 12),
      interpretation: 'This is a concrete metadata inconsistency. Blob contents were not hashed, so matching sizes do not prove digest integrity and mismatched sizes do not establish how the mismatch arose.',
    });
  }

  if (manifestScan.available && manifestScan.legacy_blob_reference_count > 0) {
    const fixBlobsStall = hasStage('fix_blobs') || linesMatching(/last_stage=fix_blobs|stage[=:]"?fix_blobs\b/i).length > 0;
    hypotheses.push({
      id: 'legacy_blob_name_migration',
      confidence: fixBlobsStall ? 'high' : 'medium',
      conclusion: 'The store still contains legacy sha256: blob filenames that Ollama startup attempts to migrate to sha256- filenames.',
      evidence: manifestScan.legacy_blob_names.slice(0, 12),
      interpretation: fixBlobsStall
        ? 'The old store contains migration work and the retained logs place startup at fix_blobs. This is the strongest available explanation for the startup stall, although slow filesystem metadata operations or a rename error may be the underlying cause.'
        : 'Legacy filenames are valid migration candidates, but their presence alone does not prove that migration caused the stall.',
    });
  }

  const partialGroups = [...(blobs.partial_groups?.values?.() || [])];
  if (partialGroups.length) {
    const referencedPartials = partialGroups.filter(group =>
      (manifestScan.missing_blobs || []).some(item =>
        item.digest === group.digest && item.partial_download));
    hypotheses.push({
      id: 'resumable_partial_download_artifacts',
      confidence: 'low',
      conclusion: 'Ollama resumable partial-download files are present in the model store.',
      evidence: {
        partial_group_count: partialGroups.length,
        referenced_by_manifest_count: referencedPartials.length,
        structurally_consistent_count: partialGroups.filter(group =>
          group.local_state_status === 'structurally_consistent_candidate').length,
        samples: partialGroups.slice(0, 12),
      },
      interpretation: 'Ollama deliberately retains partial blob and numbered sidecar files after interrupted transfers so a later pull can resume. These are not completed blobs and are not, by themselves, evidence of corruption. A manifest that references the digest while only partial files exist is an incomplete model dependency. Do not remove partial files while a pull is active; Ollama can validate and resume them, or discard inconsistent state itself.',
    });
  }

  if (manifestScan.available && manifestScan.orphan_blob_count > 0) {
    hypotheses.push({
      id: 'unreferenced_blob_residue',
      confidence: 'low',
      conclusion: 'The blob directory contains files that are not referenced by any readable manifest.',
      evidence: {
        orphan_blob_count: manifestScan.orphan_blob_count,
        orphan_blob_bytes: manifestScan.orphan_blob_bytes,
        samples: manifestScan.orphan_blob_samples,
      },
      interpretation: 'Unreferenced blobs can be leftovers from interrupted or superseded pulls. They are not proof of corruption and were not modified or removed.',
    });
  }

  const abnormalJobs = pullHistory.jobs.filter(job =>
    ['failed', 'cancelled', 'interrupted'].includes(job.status));
  if (abnormalJobs.length) {
    hypotheses.push({
      id: 'incomplete_or_failed_downloads',
      confidence: 'medium',
      conclusion: 'House recorded model-download attempts that did not end with a confirmed successful pull.',
      evidence: abnormalJobs.slice(0, 10).map(job => ({
        model: job.model, status: job.status,
        created_at: job.created_at || null, finished_at: job.finished_at || null,
        progress: job.progress || null, error: String(job.error || '').slice(0, 1000),
      })),
      interpretation: 'This establishes that downloads were interrupted or failed, not that they corrupted the store. Ollama is designed to retain partial data and resume a repeated pull. Correlation with missing/size-mismatched manifest blobs or matching log errors would strengthen the causal link.',
    });
  }

  const filesystemErrors = linesMatching(/no space left|permission denied|read-only file system|input\/output error|device or resource busy|stale file handle/i);
  if (filesystemErrors.length) {
    hypotheses.push({
      id: 'filesystem_or_capacity_error',
      confidence: 'high',
      conclusion: 'House logs contain filesystem or capacity errors during model-store activity.',
      evidence: filesystemErrors.slice(0, 12),
      interpretation: 'This points to a filesystem, permissions, or free-space issue rather than a model-format defect. Check the exact path and mount health before another large pull.',
    });
  }

  const migrationStage = hasStage('fix_blobs');
  const splitStage = hasStage('prune_split_model_dirs');
  if (migrationStage && !manifestScan.legacy_blob_names.length) {
    hypotheses.push({
      id: 'blob_store_traversal_or_io_stall',
      confidence: 'medium',
      conclusion: 'Retained startup diagnostics show Ollama stalled during the fix_blobs stage, but the current metadata scan found no legacy filenames.',
      evidence: stageLines.filter(item => /fix_blobs|last_stage/i.test(item.line)).slice(0, 12),
      interpretation: 'This shifts suspicion toward slow or blocked directory traversal, filesystem metadata access, or an operation that was not captured by the bounded scan. It does not establish that blob contents are corrupt.',
    });
  }
  if (splitStage) {
    hypotheses.push({
      id: 'split_model_directory_cleanup',
      confidence: 'medium',
      conclusion: 'Retained startup diagnostics show Ollama reached split-model-directory cleanup.',
      evidence: stageLines.filter(item => /prune_split_model/i.test(item.line)).slice(0, 12),
      interpretation: 'The startup delay may involve stale or unusual split-model directories. The store audit does not mutate or attempt to repair those directories.',
    });
  }

  if (!hypotheses.length) {
    hypotheses.push({
      id: 'insufficient_retained_evidence',
      confidence: 'low',
      conclusion: 'The available metadata and retained House history do not identify a specific failure mechanism.',
      evidence: {
        manifests_available: manifestScan.available,
        pull_history_available: pullHistory.available,
        logs_available: logEvidence.available,
      },
      interpretation: 'The clean store proves that the previous store was involved in the startup failure, but these records do not yet explain why. Avoid treating absence of retained evidence as proof that the old store was healthy.',
    });
  }
  return hypotheses;
}

export function createModelStoreTriager(options = {}) {
  const storeDirectory = typeof options.storeDirectory === 'string' && options.storeDirectory.trim()
    ? path.resolve(options.storeDirectory)
    : null;
  const pullHistoryPath = options.pullHistoryPath || null;
  const logDirectory = options.logDirectory || null;
  const maxManifestFiles = Number.isSafeInteger(options.maxManifestFiles)
    ? Math.max(1, Math.min(options.maxManifestFiles, 50_000)) : DEFAULT_MAX_MANIFESTS;
  const maxEntries = Number.isSafeInteger(options.maxEntries)
    ? Math.max(100, Math.min(options.maxEntries, 500_000)) : DEFAULT_MAX_ENTRIES;

  return async function triageModelStore() {
    const store = await inspectDirectory(storeDirectory);
    if (!store.available) {
      return {
        available: false,
        reason: store.reason,
        target: store.path,
        read_only: true,
        explanation: 'Set HOUSE_MODEL_STORE_TRIAGE_DIRECTORY to the existing store directory. Resident tool arguments cannot select a filesystem path.',
      };
    }

    const [blobScan, pullHistory, logEvidence] = await Promise.all([
      scanBlobs(path.join(store.path, 'blobs'), maxEntries),
      readPullHistory(pullHistoryPath),
      readHouseLogEvidence(logDirectory),
    ]);
    correlatePartialPullJobs(blobScan.partial_groups || new Map(), pullHistory);
    const manifestScan = await scanManifests(
      path.join(store.path, 'manifests'),
      blobScan.files,
      blobScan.partial_groups,
      { maxManifests: maxManifestFiles, maxEntries },
    );
    const hypotheses = inferHypotheses(manifestScan, blobScan, pullHistory, logEvidence);
    const manifestRecords = manifestScan.manifests || [];
    const abnormalJobs = pullHistory.jobs.filter(job =>
      ['failed', 'cancelled', 'interrupted'].includes(job.status));
    const successfulJobs = pullHistory.jobs.filter(job => job.status === 'succeeded');

    return {
      available: true,
      captured_at: new Date().toISOString(),
      target: store.path,
      read_only: true,
      scan_method: {
        manifest_json_read: true,
        filesystem_metadata_read: true,
        pull_history_read: true,
        rotating_house_logs_read: true,
        blob_contents_read: false,
        blob_hashes_verified: false,
        files_modified: false,
        files_deleted: false,
      },
      summary: {
        manifest_count: manifestScan.manifest_count,
        readable_manifest_count: manifestRecords.filter(item => !item.error).length,
        invalid_manifest_count: manifestScan.invalid_manifest_count ?? manifestScan.invalid_manifests.length,
        blob_file_count: blobScan.file_count ?? null,
        blob_total_bytes: blobScan.total_bytes ?? null,
        missing_blob_reference_count: manifestScan.missing_blob_reference_count ?? manifestScan.missing_blobs.length,
        blob_size_mismatch_count: manifestScan.size_mismatch_count ?? manifestScan.size_mismatches.length,
        legacy_blob_name_count: manifestScan.legacy_blob_reference_count ?? manifestScan.legacy_blob_names.length,
        unreferenced_blob_count: manifestScan.orphan_blob_count ?? null,
        unreferenced_blob_bytes: manifestScan.orphan_blob_bytes ?? null,
        partial_download_group_count: blobScan.partial_groups?.size ?? null,
        partial_download_logical_bytes: [...(blobScan.partial_groups?.values?.() || [])]
          .reduce((sum, group) => sum + (group.sparse_partial_size_bytes || 0) +
            group.sidecars.reduce((partSum, part) => partSum + (part.size_bytes || 0), 0), 0),
        zero_byte_blob_count: blobScan.zero_byte_files ?? null,
        retained_pull_job_count: pullHistory.jobs.length,
        successful_pull_job_count: successfulJobs.length,
        failed_cancelled_or_interrupted_pull_count: abnormalJobs.length,
      },
      scan_limits: {
        manifest_entries_truncated: manifestScan.truncated,
        blob_entries_truncated: blobScan.truncated,
        max_manifest_files: maxManifestFiles,
        max_directory_entries: maxEntries,
      },
      availability: {
        manifests: manifestScan.available ? 'available' : manifestScan.reason,
        blobs: blobScan.available ? 'available' : blobScan.reason,
        pull_history: pullHistory.available ? 'available' : pullHistory.reason,
        logs: logEvidence.available ? 'available' : logEvidence.reason,
      },
      hypotheses,
      evidence: {
        pull_jobs: pullHistory.jobs.map(job => ({
          model: job.model, status: job.status,
          created_at: job.created_at || null, updated_at: job.updated_at || null,
          finished_at: job.finished_at || null,
          progress: job.progress || null,
          last_progress_at: job.last_progress_at || null,
          error: String(job.error || '').slice(0, 1000) || null,
        })),
        startup_and_filesystem_log_lines: logEvidence.evidence_lines,
        manifest_samples: manifestRecords.slice(0, 100),
        invalid_manifests: manifestScan.invalid_manifests,
        missing_blobs: manifestScan.missing_blobs,
        size_mismatches: manifestScan.size_mismatches,
        legacy_blob_names: manifestScan.legacy_blob_names,
        partial_downloads: [...(blobScan.partial_groups?.values?.() || [])].slice(0, 100),
      },
      limitations: [
        'Blob contents were not read or cryptographically hashed; same-size blobs are not proven to match their SHA-256 names.',
        'Unreferenced blobs may be harmless leftovers from interrupted, replaced, or superseded pulls.',
        'House retains only its most recent ten managed pull attempts. The earlier browser-streamed download flow did not persist per-download job records, so its failed or cancelled attempts may be absent from this history entirely.',
        'Logs are bounded to the last 512 KiB of each retained rotating log file and may no longer contain the original failure.',
        'Partial blob files are sparse resumable downloads; their reported file sizes are logical lengths, not a measurement of physical disk blocks allocated.',
        'The scan does not modify, rename, repair, or delete model-store files.',
      ],
    };
  };
}
