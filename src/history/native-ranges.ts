import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { setImmediate as yieldTurn } from "node:timers/promises";

export const RANGE_BYTES = 2 * 1024 * 1024;
const chunkBytes = 64 * 1024;
export interface RecordRange { offset: number; length: number }
export interface ReadRange { from: number; to: number; records: RecordRange[] }
export interface ByteGuard { offset: number; length: number; digest: string }
export class NativeRangeChanged extends Error {}
type Read = (file: FileHandle, buffer: Buffer, offset: number, length: number, position: number) => Promise<number>;
export const readBytes: Read = async (file, buffer, offset, length, position) =>
  (await file.read(buffer, offset, length, position)).bytesRead;

export async function hashPrefix(file: FileHandle, end: number, read: Read) {
  const hash = createHash("sha256"), buffer = Buffer.alloc(Math.min(chunkBytes, end));
  for (let position = 0; position < end;) {
    const count = await read(file, buffer, 0, Math.min(buffer.length, end - position), position);
    if (!count) throw new NativeRangeChanged("Native journal changed while validating its prefix");
    hash.update(buffer.subarray(0, count));
    position += count;
  }
  return hash;
}

export async function committedEnd(file: FileHandle, size: number, read: Read = readBytes): Promise<number> {
  if (!size) return 0;
  const last = Buffer.alloc(1);
  if (await read(file, last, 0, 1, size - 1) !== 1) throw new NativeRangeChanged("Native journal changed while finding its boundary");
  if (last[0] === 10) return size;
  const buffer = Buffer.alloc(Math.min(chunkBytes, size));
  for (let end = size; end > 0;) {
    const start = Math.max(0, end - buffer.length);
    const count = await read(file, buffer, 0, end - start, start);
    if (count !== end - start) throw new NativeRangeChanged("Native journal changed while finding its boundary");
    const newline = buffer.lastIndexOf(10, count - 1);
    if (newline >= 0) return start + newline + 1;
    end = start;
    await yieldTurn();
  }
  return 0;
}

export async function afterRecord(file: FileHandle, after: number, end: number, read: Read = readBytes): Promise<number> {
  if (!after) return 0;
  const buffer = Buffer.alloc(chunkBytes);
  for (let position = Math.min(end, after - 1); position < end;) {
    const count = await read(file, buffer, 0, Math.min(buffer.length, end - position), position);
    if (!count) throw new NativeRangeChanged("Native journal changed while locating a cursor");
    const newline = buffer.indexOf(10, 0);
    if (newline >= 0 && newline < count) return position + newline + 1;
    position += count;
    await yieldTurn();
  }
  return end;
}

export async function backwardRange(file: FileHandle, end: number, read: Read = readBytes, budget = RANGE_BYTES, oversized = true, recordLimit = 4096): Promise<ReadRange> {
  const buffer = Buffer.alloc(chunkBytes), records: RecordRange[] = [];
  let recordEnd = end, consumed = 0;
  for (let position = end; position > 0;) {
    const start = Math.max(0, position - buffer.length);
    const count = await read(file, buffer, 0, position - start, start);
    if (count !== position - start) throw new NativeRangeChanged("Native journal changed while paging");
    for (let index = count - 1; index >= 0;) {
      const newline = buffer.lastIndexOf(10, index);
      if (newline < 0) break;
      const offset = start + newline + 1;
      if (offset < recordEnd) {
        records.push({ offset, length: recordEnd - offset - 1 });
        recordEnd = offset;
        if (records.length >= recordLimit) return { from: recordEnd, to: end, records: records.reverse() };
      }
      index = newline - 1;
    }
    consumed += count;
    if (consumed >= budget && (records.length || !oversized)) break;
    position = start;
    if (position === 0 && recordEnd > 0) {
      records.push({ offset: 0, length: recordEnd - 1 });
      recordEnd = 0;
    }
    await yieldTurn();
  }
  return { from: recordEnd, to: end, records: records.reverse() };
}

export async function forwardRange(file: FileHandle, start: number, end: number, read: Read = readBytes, budget = RANGE_BYTES): Promise<ReadRange> {
  const buffer = Buffer.alloc(chunkBytes), records: RecordRange[] = [];
  let recordStart = start, consumed = 0;
  for (let position = start; position < end;) {
    const count = await read(file, buffer, 0, Math.min(buffer.length, end - position), position);
    if (!count) throw new NativeRangeChanged("Native journal changed while paging");
    for (let index = 0; index < count;) {
      const newline = buffer.indexOf(10, index);
      if (newline < 0 || newline >= count) break;
      const next = position + newline + 1;
      records.push({ offset: recordStart, length: next - recordStart - 1 });
      recordStart = next;
      if (records.length >= 4096 || recordStart - start >= budget) return { from: start, to: recordStart, records };
      index = newline + 1;
    }
    position += count; consumed += count;
    if (records.length && consumed >= budget) break;
    await yieldTurn();
  }
  return { from: start, to: recordStart, records };
}

export async function guard(file: FileHandle, offset: number, length: number, read: Read = readBytes): Promise<ByteGuard> {
  const buffer = Buffer.alloc(length);
  let count = 0;
  while (count < length) {
    const next = await read(file, buffer, count, length - count, offset + count);
    if (!next) throw new NativeRangeChanged("Native journal changed while validating a range");
    count += next;
  }
  return { offset, length, digest: createHash("sha256").update(buffer).digest("hex") };
}

export async function guards(file: FileHandle, end: number, read: Read = readBytes): Promise<ByteGuard[]> {
  const first = await guard(file, 0, Math.min(4096, end), read);
  return end <= 4096 ? [first] : [first, await guard(file, Math.max(first.length, end - 4096), Math.min(4096, end - first.length), read)];
}

export async function verifyGuards(file: FileHandle, values: readonly ByteGuard[], read: Read = readBytes): Promise<boolean> {
  for (const value of values) if ((await guard(file, value.offset, value.length, read)).digest !== value.digest) return false;
  return true;
}
