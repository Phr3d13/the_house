/**
 * Bounded EPUB metadata, text, and declared-cover reader.
 *
 * This deliberately does not render web content, evaluate scripts, resolve
 * external resources, or extract archive files to disk. Only stored/Deflate
 * ZIP entries and a strict XML subset are accepted; cover bytes are limited
 * to explicitly declared, validated JPEG and PNG image resources.
 */
import { inflateRawSync } from 'node:zlib';
import { TextDecoder } from 'node:util';
import path from 'node:path';

const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_ENTRIES = 10_000;
const MAX_TOTAL_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;
const MAX_XML_BYTES = 1024 * 1024;
const MAX_CONTENT_DOCUMENT_BYTES = 8 * 1024 * 1024;
const MAX_SPINE_ITEMS = 2_000;
const MAX_XML_NODES = 250_000;
const MAX_XML_DEPTH = 128;
const MAX_EXTRACTED_CODE_POINTS = 8_000_000;
const MAX_COVER_IMAGE_BYTES = 8 * 1024 * 1024;
const MAX_COVER_IMAGE_DIMENSION = 12_000;
const MAX_COVER_IMAGE_PIXELS = 40_000_000;
const EPubMimeType = 'application/epub+zip';

const utf8 = new TextDecoder('utf-8', { fatal: true });

function fail(message) {
  throw Object.assign(new Error(message), { code: 'LIBRARY_EPUB_INVALID' });
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function decodeZipName(bytes, flags) {
  let name;
  try {
    name = utf8.decode(bytes);
  } catch {
    fail('EPUB archive contains a filename that is not valid UTF-8');
  }
  if (!(flags & 0x0800) && /[^\x00-\x7f]/.test(name)) {
    fail('EPUB archive filenames must use the UTF-8 flag for non-ASCII names');
  }
  if (!name || name.includes('\0') || name.includes('\\') ||
      name.startsWith('/') || /^[a-z]:/i.test(name) ||
      /[\u0000-\u001f\u007f]/.test(name)) {
    fail('EPUB archive contains an unsafe filename');
  }
  const directory = name.endsWith('/');
  const segments = name.split('/');
  if (directory) segments.pop();
  if (!segments.length || segments.some(segment =>
    !segment || segment === '.' || segment === '..')) {
    fail('EPUB archive contains an unsafe path');
  }
  return { name, directory };
}

function findEndOfCentralDirectory(buffer) {
  const minimum = Math.max(0, buffer.length - 65_557);
  for (let offset = buffer.length - 22; offset >= minimum; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== 0x06054b50) continue;
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength === buffer.length) return offset;
  }
  fail('EPUB archive has no valid ZIP directory footer');
}

function parseExtraFields(buffer, start, length) {
  const end = start + length;
  if (end > buffer.length) fail('EPUB archive has a truncated ZIP extra field');
  for (let offset = start; offset < end;) {
    if (offset + 4 > end) fail('EPUB archive has a malformed ZIP extra field');
    const id = buffer.readUInt16LE(offset);
    const size = buffer.readUInt16LE(offset + 2);
    offset += 4;
    if (offset + size > end) fail('EPUB archive has a malformed ZIP extra field');
    // ZIP64 values are deliberately outside this bounded reader's scope.
    if (id === 0x0001) fail('EPUB ZIP64 entries are not supported by this reader');
    offset += size;
  }
}

function parseArchive(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22 ||
      buffer.length > MAX_ARCHIVE_BYTES) {
    fail('EPUB archive is empty or exceeds the 64 MiB reader limit');
  }

  const eocd = findEndOfCentralDirectory(buffer);
  const diskNumber = buffer.readUInt16LE(eocd + 4);
  const centralDisk = buffer.readUInt16LE(eocd + 6);
  const entriesOnDisk = buffer.readUInt16LE(eocd + 8);
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount ||
      entryCount < 1 || entryCount > MAX_ENTRIES ||
      centralOffset + centralSize !== eocd) {
    fail('EPUB archive uses unsupported multi-disk or ZIP64 directory features');
  }

  const entries = new Map();
  const foldedNames = new Set();
  let offset = centralOffset;
  let totalUncompressed = 0;
  for (let index = 0; index < entryCount; index += 1) {
    if (offset + 46 > eocd || buffer.readUInt32LE(offset) !== 0x02014b50) {
      fail('EPUB archive has a malformed central directory');
    }
    const madeBy = buffer.readUInt16LE(offset + 4);
    const flags = buffer.readUInt16LE(offset + 8);
    const method = buffer.readUInt16LE(offset + 10);
    const crc = buffer.readUInt32LE(offset + 16);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const diskStart = buffer.readUInt16LE(offset + 34);
    const externalAttributes = buffer.readUInt32LE(offset + 38);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const recordEnd = offset + 46 + nameLength + extraLength + commentLength;
    if (!nameLength || recordEnd > eocd || diskStart !== 0 ||
        compressedSize === 0xffffffff || uncompressedSize === 0xffffffff ||
        localOffset === 0xffffffff) {
      fail('EPUB archive contains unsupported ZIP64 or truncated entries');
    }
    if ((flags & (0x0001 | 0x0040 | 0x2000)) !== 0 ||
        (flags & ~(0x0800 | 0x0008 | 0x0006)) !== 0) {
      fail('EPUB archive uses encrypted or unsupported ZIP flags');
    }
    if (method !== 0 && method !== 8) {
      fail('EPUB archive uses a compression method outside stored/Deflate');
    }
    parseExtraFields(buffer, offset + 46 + nameLength, extraLength);
    const { name, directory } = decodeZipName(
      buffer.subarray(offset + 46, offset + 46 + nameLength), flags,
    );
    if (name === 'mimetype' && extraLength !== 0) {
      fail('EPUB mimetype must not have a ZIP extra field');
    }
    const folded = name.toLocaleLowerCase('en-US');
    if (entries.has(name) || foldedNames.has(folded)) {
      fail('EPUB archive contains duplicate or ambiguous filenames');
    }
    foldedNames.add(folded);

    const hostSystem = madeBy >>> 8;
    const unixMode = externalAttributes >>> 16;
    const fileType = unixMode & 0xf000;
    if (hostSystem === 3 && fileType !== 0 &&
        fileType !== 0x8000 && fileType !== 0x4000) {
      fail('EPUB archive contains a symbolic link or special filesystem entry');
    }
    if (directory && uncompressedSize !== 0) {
      fail('EPUB archive directory entries must be empty');
    }
    if (uncompressedSize > MAX_ENTRY_BYTES) {
      fail('EPUB archive contains an entry larger than the 32 MiB safety limit');
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_TOTAL_UNCOMPRESSED_BYTES) {
      fail('EPUB archive exceeds the 128 MiB total expansion limit');
    }

    entries.set(name, {
      name, directory, flags, method, crc,
      compressedSize, uncompressedSize, localOffset,
    });
    offset = recordEnd;
  }
  if (offset !== eocd) fail('EPUB archive central directory length is inconsistent');

  const localOrder = [...entries.values()].sort((left, right) =>
    left.localOffset - right.localOffset);
  if (localOrder[0]?.name !== 'mimetype' || localOrder[0]?.localOffset !== 0) {
    fail('EPUB archive must begin with the uncompressed mimetype entry');
  }

  const ranges = [];
  for (const entry of localOrder) {
    const local = entry.localOffset;
    if (local + 30 > centralOffset || buffer.readUInt32LE(local) !== 0x04034b50) {
      fail('EPUB archive contains a malformed local ZIP header');
    }
    const flags = buffer.readUInt16LE(local + 6);
    const method = buffer.readUInt16LE(local + 8);
    const localCrc = buffer.readUInt32LE(local + 14);
    const localCompressedSize = buffer.readUInt32LE(local + 18);
    const localUncompressedSize = buffer.readUInt32LE(local + 22);
    const nameLength = buffer.readUInt16LE(local + 26);
    const extraLength = buffer.readUInt16LE(local + 28);
    const dataOffset = local + 30 + nameLength + extraLength;
    if (entry.name === 'mimetype' &&
        (method !== 0 || extraLength !== 0 || (flags & (0x0008 | 0x0006)) !== 0 ||
          entry.compressedSize !== entry.uncompressedSize)) {
      fail('EPUB mimetype must be first, stored, and have no ZIP extra field');
    }
    if (flags !== entry.flags || method !== entry.method ||
        dataOffset + entry.compressedSize > centralOffset) {
      fail('EPUB local ZIP headers do not match the central directory');
    }
    if (!(flags & 0x0008) &&
        (localCrc !== entry.crc ||
          localCompressedSize !== entry.compressedSize ||
          localUncompressedSize !== entry.uncompressedSize)) {
      fail('EPUB local ZIP sizes or checksum do not match the central directory');
    }
    parseExtraFields(buffer, local + 30 + nameLength, extraLength);
    const localName = decodeZipName(
      buffer.subarray(local + 30, local + 30 + nameLength), flags,
    ).name;
    if (localName !== entry.name) fail('EPUB ZIP filenames disagree across directory records');
    entry.dataOffset = dataOffset;
    let rangeEnd = dataOffset + entry.compressedSize;
    if (flags & 0x0008) {
      if (rangeEnd + 12 > centralOffset) fail('EPUB ZIP data descriptor is truncated');
      let descriptorOffset = rangeEnd;
      let descriptorLength = 12;
      if (buffer.readUInt32LE(descriptorOffset) === 0x08074b50) {
        descriptorOffset += 4;
        descriptorLength = 16;
      }
      if (descriptorOffset + 12 > centralOffset ||
          buffer.readUInt32LE(descriptorOffset) !== entry.crc ||
          buffer.readUInt32LE(descriptorOffset + 4) !== entry.compressedSize ||
          buffer.readUInt32LE(descriptorOffset + 8) !== entry.uncompressedSize) {
        fail('EPUB ZIP data descriptor does not match its central directory entry');
      }
      rangeEnd += descriptorLength;
    }
    ranges.push({ start: local, end: rangeEnd, name: entry.name });
  }
  ranges.sort((left, right) => left.start - right.start);
  for (let index = 1; index < ranges.length; index += 1) {
    if (ranges[index].start < ranges[index - 1].end) {
      fail('EPUB archive contains overlapping ZIP entries');
    }
  }

  return {
    entries,
    read(name, maxBytes) {
      const entry = entries.get(name);
      if (!entry || entry.directory) fail('EPUB publication references a missing resource');
      if (!Number.isSafeInteger(maxBytes) || entry.uncompressedSize > maxBytes) {
        fail('EPUB resource exceeds its specific reader size limit');
      }
      const compressed = buffer.subarray(
        entry.dataOffset, entry.dataOffset + entry.compressedSize,
      );
      let output;
      try {
        output = entry.method === 0
          ? Buffer.from(compressed)
          : inflateRawSync(compressed, { maxOutputLength: maxBytes });
      } catch {
        fail('EPUB resource could not be safely decompressed');
      }
      if (output.length !== entry.uncompressedSize || crc32(output) !== entry.crc) {
        fail('EPUB resource size or checksum is invalid');
      }
      return output;
    },
  };
}

const NAMED_XML_ENTITIES = Object.freeze({
  nbsp: '\u00a0',
  ndash: '\u2013',
  mdash: '\u2014',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  hellip: '\u2026',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
});

function decodeEntities(value) {
  if (/&(?!#(?:x[0-9a-fA-F]+|[0-9]+);|[a-zA-Z][\w.-]*;)/.test(value)) {
    fail('EPUB XML contains a malformed entity reference');
  }
  return value.replace(/&(#(?:x[0-9a-fA-F]+|[0-9]+)|[a-zA-Z][\w.-]*);/g, (match, entity) => {
    if (entity[0] !== '#') {
      if (Object.hasOwn(NAMED_XML_ENTITIES, entity)) return NAMED_XML_ENTITIES[entity];
      const predefined = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
      if (Object.hasOwn(predefined, entity)) return predefined[entity];
      fail('EPUB XML uses an unsupported named entity');
    }
    const hexadecimal = entity[1]?.toLowerCase() === 'x';
    const digits = entity.slice(hexadecimal ? 2 : 1);
    const point = Number.parseInt(digits, hexadecimal ? 16 : 10);
    if (!Number.isInteger(point) || point < 1 || point > 0x10ffff ||
        (point >= 0xd800 && point <= 0xdfff) ||
        (point < 0x20 && ![0x09, 0x0a, 0x0d].includes(point))) {
      fail('EPUB XML contains an invalid character reference');
    }
    return String.fromCodePoint(point);
  });
}

function parseAttributes(source) {
  const attributes = Object.create(null);
  let offset = 0;
  while (offset < source.length) {
    while (/\s/.test(source[offset] || '')) offset += 1;
    if (offset >= source.length) break;
    const nameMatch = /^[A-Za-z_:][A-Za-z0-9_.:-]*/.exec(source.slice(offset));
    if (!nameMatch) fail('EPUB XML contains a malformed attribute');
    const name = nameMatch[0];
    offset += name.length;
    while (/\s/.test(source[offset] || '')) offset += 1;
    if (source[offset] !== '=') fail('EPUB XML attributes must have values');
    offset += 1;
    while (/\s/.test(source[offset] || '')) offset += 1;
    const quote = source[offset];
    if (quote !== '"' && quote !== "'") fail('EPUB XML attribute values must be quoted');
    offset += 1;
    const end = source.indexOf(quote, offset);
    if (end < 0) fail('EPUB XML contains an unterminated attribute');
    if (Object.hasOwn(attributes, name)) fail('EPUB XML contains a duplicate attribute');
    const raw = source.slice(offset, end);
    if (raw.includes('<')) fail('EPUB XML attribute values cannot contain raw less-than signs');
    attributes[name] = decodeEntities(raw);
    offset = end + 1;
  }
  return attributes;
}

function isXmlProlog(value) {
  let offset = value.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (offset < value.length) {
    if (/\s/.test(value[offset])) {
      offset += 1;
      continue;
    }
    if (value.startsWith('<?', offset)) {
      const end = value.indexOf('?>', offset + 2);
      if (end < 0) return false;
      offset = end + 2;
      continue;
    }
    if (value.startsWith('<!--', offset)) {
      const end = value.indexOf('-->', offset + 4);
      if (end < 0 || value.slice(offset + 4, end).includes('--')) return false;
      offset = end + 3;
      continue;
    }
    return false;
  }
  return true;
}

function stripSafeHtml5Doctype(xml) {
  const match = /<!\s*DOCTYPE\b/i.exec(xml);
  if (!match) return xml;

  const start = match.index;
  if (!isXmlProlog(xml.slice(0, start))) {
    fail('EPUB XML document types and custom entities are not accepted');
  }

  let end = start + 2;
  let quote = null;
  for (; end < xml.length; end += 1) {
    const character = xml[end];
    if (quote) {
      if (character === quote) quote = null;
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '>') {
      break;
    }
  }
  if (end >= xml.length || quote) {
    fail('EPUB XML document types and custom entities are not accepted');
  }

  const declaration = xml.slice(start, end + 1);
  if (!/^<!DOCTYPE\s+html\s*>$/.test(declaration)) {
    fail('EPUB XML document types and custom entities are not accepted');
  }
  return xml.slice(0, start) + xml.slice(end + 1);
}

function parseXml(xml, handlers = {}, { allowHtml5Doctype = false } = {}) {
  if (typeof xml !== 'string' || !xml || xml.length > MAX_XML_BYTES) {
    fail('EPUB XML document is empty or exceeds the 1 MiB XML limit');
  }
  if (allowHtml5Doctype) xml = stripSafeHtml5Doctype(xml);
  if (/<!\s*(?:DOCTYPE|ENTITY)/i.test(xml)) {
    fail('EPUB XML document types and custom entities are not accepted');
  }
  const stack = [];
  let offset = 0;
  let roots = 0;
  let nodes = 0;
  while (offset < xml.length) {
    if (++nodes > MAX_XML_NODES) fail('EPUB XML contains too many nodes');
    const open = xml.indexOf('<', offset);
    if (open < 0) {
      const trailing = xml.slice(offset);
      if (stack.length) {
        const text = decodeEntities(trailing);
        handlers.text?.(text);
      } else if (trailing.trim()) fail('EPUB XML has text outside its root element');
      break;
    }
    if (open > offset) {
      const rawText = xml.slice(offset, open);
      if (!stack.length && rawText.trim()) fail('EPUB XML has text outside its root element');
      if (stack.length) handlers.text?.(decodeEntities(rawText));
    }
    if (xml.startsWith('<!--', open)) {
      const end = xml.indexOf('-->', open + 4);
      if (end < 0 || xml.slice(open + 4, end).includes('--')) {
        fail('EPUB XML contains an invalid comment');
      }
      offset = end + 3;
      continue;
    }
    if (xml.startsWith('<![CDATA[', open)) {
      const end = xml.indexOf(']]>', open + 9);
      if (end < 0 || !stack.length) fail('EPUB XML contains an invalid CDATA section');
      handlers.text?.(xml.slice(open + 9, end));
      offset = end + 3;
      continue;
    }
    if (xml.startsWith('<?', open)) {
      const end = xml.indexOf('?>', open + 2);
      if (end < 0) fail('EPUB XML contains an unterminated processing instruction');
      offset = end + 2;
      continue;
    }
    if (xml.startsWith('<!', open)) fail('EPUB XML contains an unsupported declaration');

    let end = open + 1;
    let quote = null;
    for (; end < xml.length; end += 1) {
      const character = xml[end];
      if (quote) {
        if (character === quote) quote = null;
      } else if (character === '"' || character === "'") {
        quote = character;
      } else if (character === '>') {
        break;
      }
    }
    if (end >= xml.length || quote) fail('EPUB XML contains an unterminated tag');
    const rawTag = xml.slice(open + 1, end);
    if (rawTag.startsWith('/')) {
      const name = rawTag.slice(1).trim();
      if (!/^[A-Za-z_:][A-Za-z0-9_.:-]*$/.test(name) || stack.pop() !== name) {
        fail('EPUB XML elements are not properly nested');
      }
      handlers.end?.(name);
    } else {
      const selfClosing = /\/\s*$/.test(rawTag);
      const body = selfClosing ? rawTag.replace(/\/\s*$/, '') : rawTag;
      const nameMatch = /^([A-Za-z_:][A-Za-z0-9_.:-]*)(?=\s|$)/.exec(body);
      if (!nameMatch) fail('EPUB XML contains a malformed element');
      const name = nameMatch[1];
      const attributes = parseAttributes(body.slice(name.length));
      if (stack.length === 0) {
        roots += 1;
        if (roots > 1) fail('EPUB XML contains multiple root elements');
      }
      if (!selfClosing && stack.length + 1 > MAX_XML_DEPTH) {
        fail('EPUB XML nesting exceeds the safety limit');
      }
      handlers.start?.(name, attributes);
      if (selfClosing) handlers.end?.(name);
      else stack.push(name);
    }
    offset = end + 1;
  }
  if (stack.length || roots !== 1) fail('EPUB XML document is incomplete');
}

function localName(name) {
  return name.slice(name.lastIndexOf(':') + 1).toLowerCase();
}

function decodeArchivePath(value, base = '') {
  if (typeof value !== 'string' || !value || value.startsWith('/') ||
      value.startsWith('//') || value.includes('\\') || /^[a-z][a-z0-9+.-]*:/i.test(value)) {
    fail('EPUB publication contains an unsafe package resource path');
  }
  let decoded;
  try {
    decoded = decodeURIComponent(value.split(/[?#]/, 1)[0]);
  } catch {
    fail('EPUB publication contains an invalid percent-encoded resource path');
  }
  if (!decoded || decoded.includes('\\') || decoded.includes('\0') ||
      /[\u0000-\u001f\u007f]/.test(decoded)) {
    fail('EPUB publication contains an invalid resource path');
  }
  const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(base), decoded));
  if (!resolved || resolved === '.' || resolved === '..' ||
      resolved.startsWith('../') || resolved.startsWith('/')) {
    fail('EPUB publication resource path escapes the archive root');
  }
  return resolved;
}

function extractDocumentText(xml) {
  const output = [];
  const headingParts = [];
  const blocked = new Set([
    'head', 'script', 'style', 'svg', 'math', 'form', 'iframe', 'object',
    'embed', 'audio', 'video', 'canvas', 'noscript', 'template',
  ]);
  const blockElements = new Set([
    'address', 'article', 'aside', 'blockquote', 'body', 'caption', 'dd', 'div',
    'dl', 'dt', 'figcaption', 'figure', 'footer', 'h1', 'h2', 'h3', 'h4', 'h5',
    'h6', 'header', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section', 'table',
    'td', 'th', 'tr', 'ul',
  ]);
  let suppressedDepth = 0;
  let bodySeen = false;
  let headingTag = null;
  let headingCaptured = false;
  parseXml(xml, {
    start(name, attributes) {
      const tag = localName(name);
      const hidden = Object.hasOwn(attributes, 'hidden') ||
        String(attributes['aria-hidden'] || '').toLowerCase() === 'true' ||
        /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attributes.style || '');
      if (suppressedDepth > 0 || blocked.has(tag) || hidden) {
        suppressedDepth += 1;
        return;
      }
      if (tag === 'body') bodySeen = true;
      if (bodySeen && !headingTag && !headingCaptured && /^h[1-6]$/.test(tag)) headingTag = tag;
      if (bodySeen && (blockElements.has(tag) || tag === 'br')) output.push('\n');
    },
    end(name) {
      const tag = localName(name);
      if (suppressedDepth > 0) {
        suppressedDepth -= 1;
        return;
      }
      if (headingTag === tag) {
        headingTag = null;
        headingCaptured = true;
      }
      if (bodySeen && blockElements.has(tag)) output.push('\n');
    },
    text(value) {
      if (suppressedDepth === 0 && bodySeen) {
        output.push(value);
        if (headingTag) headingParts.push(value);
      }
    },
  }, { allowHtml5Doctype: true });
  if (!bodySeen) fail('EPUB content document has no body element');
  const text = output.join('')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return {
    text,
    title: headingParts.join('').replace(/\s+/g, ' ').trim(),
  };
}

function codePointLength(value) {
  let count = 0;
  for (let offset = 0; offset < value.length; count += 1) {
    offset += value.codePointAt(offset) > 0xffff ? 2 : 1;
  }
  return count;
}

export function sliceEpubText(value, offset = 0, limit = 12_000) {
  if (typeof value !== 'string' || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 16_000) {
    throw new TypeError('EPUB text chunk parameters are invalid');
  }
  const total = codePointLength(value);
  if (offset > total) throw new RangeError('The requested EPUB text offset is beyond the end of this item');
  let sourceOffset = 0;
  let position = 0;
  while (sourceOffset < value.length && position < offset) {
    sourceOffset += value.codePointAt(sourceOffset) > 0xffff ? 2 : 1;
    position += 1;
  }
  const start = sourceOffset;
  let count = 0;
  while (sourceOffset < value.length && count < limit) {
    sourceOffset += value.codePointAt(sourceOffset) > 0xffff ? 2 : 1;
    count += 1;
  }
  return {
    text: value.slice(start, sourceOffset),
    next_offset: position + count,
    total_characters: total,
  };
}

function resolveEpubPackage(buffer) {
  const archive = parseArchive(buffer);
  const mimetype = archive.read('mimetype', 64);
  if (mimetype.toString('ascii') !== EPubMimeType) {
    fail('EPUB archive does not contain the required mimetype identifier');
  }

  const containerBytes = archive.read('META-INF/container.xml', MAX_XML_BYTES);
  let packagePath = null;
  parseXml(utf8.decode(containerBytes), {
    start(name, attributes) {
      if (localName(name) !== 'rootfile' || packagePath) return;
      const mediaType = String(attributes['media-type'] || '').toLowerCase();
      if (!mediaType || mediaType === 'application/oebps-package+xml') {
        packagePath = decodeArchivePath(attributes['full-path'] || '');
      }
    },
  });
  if (!packagePath) fail('EPUB container.xml does not identify a package document');
  return { archive, packagePath, packageBytes: archive.read(packagePath, MAX_XML_BYTES) };
}

function extractPackageMetadata(packageBytes) {
  const fields = {
    title: [],
    creator: [],
    language: [],
    description: [],
    identifier: [],
  };
  const collectionMetadata = [];
  let metadataDepth = null;
  let depth = 0;
  let fieldCapture = null;
  let metaCapture = null;
  parseXml(utf8.decode(packageBytes), {
    start(name, attributes) {
      depth += 1;
      const tag = localName(name);
      if (tag === 'metadata' && metadataDepth === null) {
        metadataDepth = depth;
        return;
      }
      if (metadataDepth === null) return;
      if (Object.hasOwn(fields, tag) && !fieldCapture) {
        fieldCapture = { tag, depth, text: '' };
      }
      if (tag === 'meta' && !metaCapture) {
        const property = String(attributes.property || '').trim().toLowerCase();
        if (property === 'belongs-to-collection' || property === 'collection-type') {
          metaCapture = {
            property,
            refines: String(attributes.refines || '').trim(),
            depth,
            text: '',
          };
        }
      }
    },
    text(value) {
      if (fieldCapture) fieldCapture.text += value;
      if (metaCapture) metaCapture.text += value;
    },
    end(name) {
      const tag = localName(name);
      if (fieldCapture && fieldCapture.depth === depth && fieldCapture.tag === tag) {
        const value = fieldCapture.text.replace(/\s+/g, ' ').trim();
        if (value) fields[tag].push(value);
        fieldCapture = null;
      }
      if (metaCapture && metaCapture.depth === depth && tag === 'meta') {
        const value = metaCapture.text.replace(/\s+/g, ' ').trim();
        if (value) collectionMetadata.push({ ...metaCapture, text: value });
        metaCapture = null;
      }
      if (metadataDepth === depth && tag === 'metadata') metadataDepth = null;
      depth -= 1;
    },
  });

  const collectionTypes = new Map(collectionMetadata
    .filter(entry => entry.property === 'collection-type' && entry.refines.startsWith('#'))
    .map(entry => [entry.refines.slice(1), entry.text.toLowerCase()]));
  const series = collectionMetadata.find(entry =>
    entry.property === 'belongs-to-collection' &&
    (!entry.refines || collectionTypes.get(entry.refines.slice(1)) === 'series'));
  const normalize = (value, limit) => value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').slice(0, limit);
  const metadata = {};
  const title = fields.title[0];
  const creator = fields.creator.join('; ');
  const language = fields.language[0];
  const description = fields.description[0];
  const identifiers = [...new Set(fields.identifier.map(value => normalize(value, 300)).filter(Boolean))].slice(0, 20);
  if (title) metadata.title = normalize(title, 500);
  if (creator) metadata.creator = normalize(creator, 500);
  if (language) metadata.language = normalize(language, 64);
  if (description) metadata.description = normalize(description, 12_000);
  if (series) metadata.series = normalize(series.text, 500);
  if (identifiers.length) metadata.identifiers = identifiers;
  return metadata;
}

export function extractEpubMetadata(buffer) {
  const publication = resolveEpubPackage(buffer);
  return {
    ...extractPackageMetadata(publication.packageBytes),
    package_path: publication.packagePath,
  };
}

export function extractEpubPublication(buffer) {
  const { archive, packagePath, packageBytes } = resolveEpubPackage(buffer);
  const manifest = new Map();
  const spine = [];
  parseXml(utf8.decode(packageBytes), {
    start(name, attributes) {
      const tag = localName(name);
      if (tag === 'item') {
        const id = attributes.id;
        const href = attributes.href;
        const mediaType = String(attributes['media-type'] || '').toLowerCase();
        if (!id || !href || !mediaType || manifest.has(id)) {
          fail('EPUB package manifest contains an invalid or duplicate item');
        }
        manifest.set(id, {
          href: decodeArchivePath(href, packagePath),
          mediaType,
        });
      } else if (tag === 'itemref') {
        const idref = attributes.idref;
        if (!idref) fail('EPUB spine contains an item without an idref');
        if (String(attributes.linear || 'yes').toLowerCase() !== 'no') spine.push(idref);
      }
    },
  });
  if (!spine.length || spine.length > MAX_SPINE_ITEMS) {
    fail('EPUB spine is empty or exceeds the 2,000 document limit');
  }

  const documents = [];
  let totalCharacters = 0;
  for (const idref of spine) {
    const item = manifest.get(idref);
    if (!item) fail('EPUB spine references an unknown manifest item');
    if (item.mediaType !== 'application/xhtml+xml') continue;
    const bytes = archive.read(item.href, MAX_CONTENT_DOCUMENT_BYTES);
    const extracted = extractDocumentText(utf8.decode(bytes));
    if (extracted.text) {
      const length = codePointLength(extracted.text);
      totalCharacters += length + (documents.length ? 2 : 0);
      if (totalCharacters > MAX_EXTRACTED_CODE_POINTS) {
        fail('EPUB extracted text exceeds the 8-million-character safety limit');
      }
      documents.push({
        title: extracted.title || `Section ${documents.length + 1}`,
        text: extracted.text,
        length,
      });
    }
  }
  if (!documents.length) fail('EPUB spine contains no readable XHTML content documents');

  const chapters = [];
  let offset = 0;
  for (let index = 0; index < documents.length; index += 1) {
    const document = documents[index];
    chapters.push({
      index: index + 1,
      title: document.title,
      start_offset: offset,
      end_offset: offset + document.length,
    });
    offset += document.length + (index + 1 < documents.length ? 2 : 0);
  }
  const text = documents.map(document => document.text).join('\n\n');
  return {
    text,
    chapters,
    total_characters: totalCharacters,
    metadata: extractPackageMetadata(packageBytes),
  };
}


function validateCoverDimensions(width, height) {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
      width < 1 || height < 1 ||
      width > MAX_COVER_IMAGE_DIMENSION || height > MAX_COVER_IMAGE_DIMENSION ||
      width * height > MAX_COVER_IMAGE_PIXELS) {
    fail('EPUB cover dimensions exceed the bounded image safety limits');
  }
  return { width, height };
}

function inspectCoverImage(bytes, mediaType) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 24 ||
      bytes.length > MAX_COVER_IMAGE_BYTES) {
    fail('EPUB cover image is empty or exceeds the 8 MiB image limit');
  }

  const pngSignature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (mediaType === 'image/png' && bytes.subarray(0, 8).equals(pngSignature)) {
    let offset = 8;
    let sawHeader = false;
    let sawData = false;
    let sawEnd = false;
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset);
      const type = bytes.toString('ascii', offset + 4, offset + 8);
      const end = offset + 12 + length;
      if (end > bytes.length) fail('EPUB PNG cover contains a truncated chunk');
      const chunk = bytes.subarray(offset + 4, offset + 8 + length);
      if (crc32(chunk) !== bytes.readUInt32BE(offset + 8 + length)) {
        fail('EPUB PNG cover contains an invalid chunk checksum');
      }
      if (!sawHeader) {
        if (type !== 'IHDR' || length !== 13) {
          fail('EPUB PNG cover does not begin with a valid image header');
        }
        const bitDepth = bytes[offset + 16];
        const colorType = bytes[offset + 17];
        const compressionMethod = bytes[offset + 18];
        const filterMethod = bytes[offset + 19];
        const interlaceMethod = bytes[offset + 20];
        const supportedDepths = {
          0: [1, 2, 4, 8, 16],
          2: [8, 16],
          3: [1, 2, 4, 8],
          4: [8, 16],
          6: [8, 16],
        };
        if (!supportedDepths[colorType]?.includes(bitDepth) ||
            compressionMethod !== 0 || filterMethod !== 0 ||
            ![0, 1].includes(interlaceMethod)) {
          fail('EPUB PNG cover contains unsupported image header settings');
        }
        sawHeader = true;
      } else if (type === 'IHDR') {
        fail('EPUB PNG cover contains multiple image headers');
      }
      if (type === 'IDAT') sawData = true;
      if (type === 'IEND') {
        if (length !== 0) fail('EPUB PNG cover has an invalid end chunk');
        sawEnd = true;
        offset = end;
        break;
      }
      const isCritical = (type.charCodeAt(0) & 0x20) === 0;
      if (isCritical && !['IHDR', 'PLTE', 'IDAT', 'IEND'].includes(type)) {
        fail('EPUB PNG cover uses an unsupported critical chunk');
      }
      offset = end;
    }
    if (!sawHeader || !sawData || !sawEnd || offset !== bytes.length) {
      fail('EPUB PNG cover is incomplete');
    }
    return {
      mime_type: 'image/png',
      extension: 'png',
      ...validateCoverDimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20)),
    };
  }

  if (mediaType === 'image/jpeg' && bytes[0] === 0xff && bytes[1] === 0xd8) {
    const startOfFrame = new Set([
      0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7,
      0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
    ]);
    let offset = 2;
    while (offset < bytes.length) {
      if (bytes[offset] !== 0xff) {
        fail('EPUB JPEG cover contains a malformed marker');
      }
      while (bytes[offset] === 0xff) offset += 1;
      if (offset >= bytes.length) break;
      const marker = bytes[offset++];
      if (marker === 0xd9 || marker === 0xda) break;
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
      if (offset + 2 > bytes.length) break;
      const segmentLength = bytes.readUInt16BE(offset);
      if (segmentLength < 2 || offset + segmentLength > bytes.length) {
        fail('EPUB JPEG cover contains a truncated segment');
      }
      if (startOfFrame.has(marker)) {
        if (segmentLength < 11) fail('EPUB JPEG cover has an invalid frame header');
        const components = bytes[offset + 7];
        const precision = bytes[offset + 2];
        if (![1, 3, 4].includes(components) ||
            segmentLength !== 8 + components * 3 ||
            ![8, 12, 16].includes(precision)) {
          fail('EPUB JPEG cover has unsupported frame settings');
        }
        return {
          mime_type: 'image/jpeg',
          extension: 'jpg',
          ...validateCoverDimensions(
            bytes.readUInt16BE(offset + 5),
            bytes.readUInt16BE(offset + 3),
          ),
        };
      }
      offset += segmentLength;
    }
    fail('EPUB JPEG cover does not contain a supported image frame');
  }

  fail('EPUB cover must be a validated JPEG or PNG image');
}

/**
 * Extracts only an explicitly declared EPUB cover image. SVG, remote URLs,
 * scripts, and other active or unsupported resources are never returned.
 */
export function extractEpubCover(buffer) {
  const { archive, packagePath, packageBytes } = resolveEpubPackage(buffer);
  const manifest = new Map();
  let metadataDepth = null;
  let manifestDepth = null;
  let depth = 0;
  let legacyCoverId = null;
  let epub3CoverId = null;

  parseXml(utf8.decode(packageBytes), {
    start(name, attributes) {
      depth += 1;
      const tag = localName(name);
      if (tag === 'metadata' && metadataDepth === null) metadataDepth = depth;
      if (tag === 'manifest' && manifestDepth === null) manifestDepth = depth;

      if (metadataDepth !== null && tag === 'meta' &&
          String(attributes.name || '').trim().toLowerCase() === 'cover') {
        const id = String(attributes.content || '').trim();
        if (id) {
          if (legacyCoverId && legacyCoverId !== id) {
            fail('EPUB metadata declares ambiguous legacy cover references');
          }
          legacyCoverId = id;
        }
      }

      if (manifestDepth !== null && tag === 'item') {
        const id = String(attributes.id || '').trim();
        if (!id) return;
        if (manifest.has(id)) fail('EPUB package manifest contains a duplicate item ID');
        const properties = String(attributes.properties || '').trim().split(/\s+/).filter(Boolean);
        manifest.set(id, {
          href: attributes.href || '',
          mediaType: String(attributes['media-type'] || '').trim().toLowerCase(),
        });
        if (properties.includes('cover-image')) {
          if (epub3CoverId && epub3CoverId !== id) {
            fail('EPUB manifest declares multiple cover images');
          }
          epub3CoverId = id;
        }
      }
    },
    end(name) {
      const tag = localName(name);
      if (metadataDepth === depth && tag === 'metadata') metadataDepth = null;
      if (manifestDepth === depth && tag === 'manifest') manifestDepth = null;
      depth -= 1;
    },
  });

  const coverId = epub3CoverId || legacyCoverId;
  if (!coverId) return null;
  const item = manifest.get(coverId);
  if (!item || !item.href || !item.mediaType) {
    fail('EPUB cover reference does not identify a manifest image');
  }
  if (!['image/jpeg', 'image/png'].includes(item.mediaType)) return null;

  const resourcePath = decodeArchivePath(item.href, packagePath);
  const bytes = archive.read(resourcePath, MAX_COVER_IMAGE_BYTES);
  const image = inspectCoverImage(bytes, item.mediaType);
  return { ...image, bytes };
}

export function extractEpubText(buffer) {
  return extractEpubPublication(buffer).text;
}
