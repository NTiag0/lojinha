import { Buffer } from 'node:buffer';

const encoder = new TextEncoder();

// Read image bytes from KV in bounded chunks. The edge never parses or copies
// the entire base64 backup, while downloaded files keep the original format.
export function backupStream(manifest, images) {
  async function* chunks() {
    yield encoder.encode('{"version":1,"settings":' + JSON.stringify(manifest.settings) + ',"records":{');
    let firstKind = true;
    for (const [kind, rows] of Object.entries(manifest.records)) {
      yield encoder.encode((firstKind ? '' : ',') + JSON.stringify(kind) + ':[');
      firstKind = false;
      let firstRow = true;
      for (const row of rows) {
        if (!firstRow) yield encoder.encode(',');
        firstRow = false;
        if (kind !== 'products' || !row.photo?.startsWith('/api/photos/')) {
          yield encoder.encode(JSON.stringify(row));
          continue;
        }
        const key = row.photo.slice('/api/photos/'.length);
        const image = await images.getWithMetadata(key, {type: 'stream'});
        if (!image.value) throw new Error('Backup image cache unavailable');
        const fields = {...row};
        delete fields.photo;
        yield encoder.encode(JSON.stringify(fields).slice(0, -1) + ',"photo":"data:' + image.metadata.contentType + ';base64,');
        const reader = image.value.getReader();
        let carry = Buffer.alloc(0);
        try {
          while (true) {
            const {value, done} = await reader.read();
            if (done) break;
            const bytes = carry.length ? Buffer.concat([carry, value]) : Buffer.from(value);
            const length = bytes.length - bytes.length % 3;
            if (length) yield encoder.encode(bytes.subarray(0, length).toString('base64'));
            carry = Buffer.from(bytes.subarray(length));
          }
          if (carry.length) yield encoder.encode(carry.toString('base64'));
        } finally { reader.releaseLock(); }
        yield encoder.encode('"}');
      }
      yield encoder.encode(']');
    }
    yield encoder.encode('}}');
  }
  return ReadableStream.from(chunks());
}
