import { open } from "node:fs/promises";
import { inflateRawSync } from "node:zlib";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;
const EOCD_MIN_SIZE = 22;
const MAX_COMMENT_SIZE = 0xffff;
const MAX_CHART_BYTES = 16 * 1024 * 1024;
const MAX_CENTRAL_DIRECTORY_BYTES = 32 * 1024 * 1024;

export class ChartPackageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChartPackageError";
  }
}

export interface ChartMetadata {
  creator: string;
  title: string;
}

interface CentralDirectoryEntry {
  name: string;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
}

export interface ChartDocumentReader {
  readonly size: number;
  read(position: number, length: number): Promise<Buffer>;
}

export async function readChartMetadata(filePath: string): Promise<ChartMetadata> {
  const handle = await open(filePath, "r");
  try {
    const { size } = await handle.stat();
    return await readChartMetadataFromReader(createFileReader(handle, size));
  } finally {
    await handle.close();
  }
}

export async function readChartMetadataFromReader(
  reader: ChartDocumentReader,
): Promise<ChartMetadata> {
  const content = await readChartDocument(reader);
  return parseChartDocument(content);
}

function createFileReader(
  handle: Awaited<ReturnType<typeof open>>,
  size: number,
): ChartDocumentReader {
  return {
    size,
    async read(position: number, length: number): Promise<Buffer> {
      const buffer = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const { bytesRead } = await handle.read(
          buffer,
          read,
          length - read,
          position + read,
        );
        if (bytesRead === 0) break;
        read += bytesRead;
      }
      return buffer.subarray(0, read);
    },
  };
}

export function parseChartDocument(content: Buffer): ChartMetadata {
  let text = content.toString("utf8");
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);

  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new ChartPackageError("chart.lp is not valid JSON");
  }

  const general = isRecord(document) ? document.General : undefined;
  if (!isRecord(general)) {
    throw new ChartPackageError('chart.lp is missing the "General" object');
  }

  return {
    creator: typeof general.Creator === "string" ? general.Creator.trim() : "",
    title: typeof general.Title === "string" ? general.Title.trim() : "",
  };
}

async function readChartDocument(reader: ChartDocumentReader): Promise<Buffer> {
  const size = reader.size;
  if (size < EOCD_MIN_SIZE) {
    throw new ChartPackageError("file is too small to be a .lpz archive");
  }

  const tailLength = Math.min(size, EOCD_MIN_SIZE + MAX_COMMENT_SIZE);
  const tail = Buffer.alloc(tailLength);
  await readExact(reader, tail, size - tailLength);

  const eocdIndex = findEndOfCentralDirectory(tail);
  if (eocdIndex < 0) {
    throw new ChartPackageError("archive has no ZIP end-of-central-directory record");
  }
  const eocdOffset = size - tailLength + eocdIndex;

  const totalEntries = tail.readUInt16LE(eocdIndex + 10);
  const directorySize = tail.readUInt32LE(eocdIndex + 12);
  const directoryOffset = tail.readUInt32LE(eocdIndex + 16);
  if (
    totalEntries === 0xffff ||
    directorySize === 0xffffffff ||
    directoryOffset === 0xffffffff
  ) {
    throw new ChartPackageError("ZIP64 archives are not supported");
  }
  if (directorySize === 0 || totalEntries === 0) {
    throw new ChartPackageError("archive is empty");
  }
  if (directorySize > MAX_CENTRAL_DIRECTORY_BYTES) {
    throw new ChartPackageError("archive central directory is too large");
  }
  if (directoryOffset + directorySize > eocdOffset) {
    throw new ChartPackageError("archive central directory is corrupt");
  }

  const directory = Buffer.alloc(directorySize);
  await readExact(reader, directory, directoryOffset);
  const entry = selectChartEntry(
    parseCentralDirectory(directory, totalEntries),
  );

  if (entry.uncompressedSize > MAX_CHART_BYTES) {
    throw new ChartPackageError("chart.lp is too large");
  }
  if (entry.compressedSize > MAX_CHART_BYTES) {
    throw new ChartPackageError("chart.lp is too large");
  }

  const localHeader = Buffer.alloc(30);
  await readExact(reader, localHeader, entry.localOffset);
  if (localHeader.readUInt32LE(0) !== LOCAL_FILE_SIGNATURE) {
    throw new ChartPackageError("chart.lp local header is corrupt");
  }
  const dataOffset =
    entry.localOffset + 30 + localHeader.readUInt16LE(26) + localHeader.readUInt16LE(28);
  if (dataOffset + entry.compressedSize > size) {
    throw new ChartPackageError("chart.lp data is truncated");
  }

  const data = Buffer.alloc(entry.compressedSize);
  await readExact(reader, data, dataOffset);

  if (entry.method === 0) return data;
  if (entry.method === 8) {
    try {
      return inflateRawSync(data, { maxOutputLength: MAX_CHART_BYTES });
    } catch {
      throw new ChartPackageError("chart.lp could not be decompressed");
    }
  }
  throw new ChartPackageError(`unsupported ZIP compression method ${entry.method}`);
}

function findEndOfCentralDirectory(tail: Buffer): number {
  for (let index = tail.length - EOCD_MIN_SIZE; index >= 0; index -= 1) {
    if (tail.readUInt32LE(index) !== EOCD_SIGNATURE) continue;
    const commentLength = tail.readUInt16LE(index + 20);
    if (index + EOCD_MIN_SIZE + commentLength === tail.length) return index;
  }
  return -1;
}

function parseCentralDirectory(directory: Buffer, totalEntries: number): CentralDirectoryEntry[] {
  const entries: CentralDirectoryEntry[] = [];
  let offset = 0;

  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > directory.length) {
      throw new ChartPackageError("archive central directory is truncated");
    }
    if (directory.readUInt32LE(offset) !== CENTRAL_DIRECTORY_SIGNATURE) {
      throw new ChartPackageError("archive central directory is corrupt");
    }

    const flags = directory.readUInt16LE(offset + 8);
    const method = directory.readUInt16LE(offset + 10);
    const compressedSize = directory.readUInt32LE(offset + 20);
    const uncompressedSize = directory.readUInt32LE(offset + 24);
    const nameLength = directory.readUInt16LE(offset + 28);
    const extraLength = directory.readUInt16LE(offset + 30);
    const commentLength = directory.readUInt16LE(offset + 32);
    const localOffset = directory.readUInt32LE(offset + 42);
    const next =
      offset + 46 + nameLength + extraLength + commentLength;
    if (next > directory.length) {
      throw new ChartPackageError("archive central directory is truncated");
    }
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localOffset === 0xffffffff
    ) {
      throw new ChartPackageError("ZIP64 archives are not supported");
    }

    const name = directory
      .subarray(offset + 46, offset + 46 + nameLength)
      .toString((flags & 0x800) !== 0 ? "utf8" : "latin1");
    if (!name.endsWith("/")) {
      entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
    }
    offset = next;
  }

  return entries;
}

function selectChartEntry(entries: CentralDirectoryEntry[]): CentralDirectoryEntry {
  const candidates = entries.filter((entry) => chartEntryRank(entry.name) < 2);
  if (candidates.length === 0) {
    throw new ChartPackageError("archive does not contain chart.lp");
  }
  candidates.sort(
    (left, right) =>
      chartEntryRank(left.name) - chartEntryRank(right.name) ||
      left.name.length - right.name.length,
  );
  return candidates[0] as CentralDirectoryEntry;
}

function chartEntryRank(name: string): number {
  const normalized = name.replaceAll("\\", "/").toLowerCase();
  if (normalized === "chart.lp") return 0;
  if (normalized.endsWith("/chart.lp")) return 1;
  return 2;
}

async function readExact(
  reader: ChartDocumentReader,
  buffer: Buffer,
  position: number,
): Promise<void> {
  let read = 0;
  while (read < buffer.length) {
    const chunk = await reader.read(position + read, buffer.length - read);
    if (chunk.length === 0) {
      throw new ChartPackageError("archive is truncated");
    }
    chunk.copy(buffer, read, 0, Math.min(chunk.length, buffer.length - read));
    read += Math.min(chunk.length, buffer.length - read);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
