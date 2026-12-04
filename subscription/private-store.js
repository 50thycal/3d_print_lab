import { BlobPreconditionFailedError, del, get, list, put } from '@vercel/blob';

const privateAccess = { access: 'private' };

export const privateStore = {
  async read(path, { immutable = false } = {}) {
    // Compressed responses carry a different ETag from the stored bytes. Conditional writes need the original.
    const found = await get(path, {
      ...privateAccess, useCache: false, ...(!immutable && { headers: { 'accept-encoding': 'identity' } }),
      abortSignal: AbortSignal.timeout(12_000),
    });
    return found ? { data: await new Response(found.stream).json(), etag: found.blob.etag } : null;
  },
  async write(path, data, etag) {
    try {
      return await put(path, JSON.stringify(data), {
        ...privateAccess, contentType: 'application/json', addRandomSuffix: false, abortSignal: AbortSignal.timeout(12_000),
        ...(etag && { ifMatch: etag, allowOverwrite: true }),
      });
    } catch (error) {
      if (error instanceof BlobPreconditionFailedError || /already exists/i.test(error?.message)) return null;
      throw error;
    }
  },
  remove(path) {
    return del(path, { abortSignal: AbortSignal.timeout(12_000) });
  },
  async paths(prefix, cursor) {
    const { blobs, cursor: next, hasMore } = await list({ prefix, cursor, limit: 100 });
    return { paths: blobs.map(blob => blob.pathname), cursor: hasMore ? next : null };
  },
  asset(path) {
    return get(path, privateAccess);
  },
  writeAsset(path, bytes, contentType) {
    return put(path, bytes, { ...privateAccess, allowOverwrite: true, addRandomSuffix: false, contentType });
  },
};

export async function updateRecord(store, path, modify) {
  for (let attempt = 0; attempt < 6; attempt++) {
    const previous = await store.read(path);
    const next = modify(previous?.data);
    if (next === previous?.data) return next;
    if (await store.write(path, next, previous?.etag)) return next;
  }
  throw new Error('The workspace changed concurrently. Please retry.');
}
