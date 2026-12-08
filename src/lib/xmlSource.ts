/**
 * The byte source handed to a `DbSinks.xml` consumer.
 *
 * `path` is set only when the bytes already exist in a file we may re-open (a local upload, a
 * download to disk, ...). That path is caller-owned: the scanner must never delete it. When there
 * is no path the scanner may spool `openStream()` once to obtain a replayable copy.
 *
 * `openStream()` is single-use for archive members and replayable for path-backed sources.
 * Iterating the object itself (for await) uses the first stream, so older consumers such as the
 * inspect route keep working unchanged.
 */
export type XmlSource = AsyncIterable<Buffer | Uint8Array> & {
  path?: string;
  bytes: number;
  openStream: () => AsyncIterable<Buffer | Uint8Array>;
};

export function makeXmlSource(
  openStream: () => AsyncIterable<Buffer | Uint8Array>,
  bytes: number,
  filePath?: string,
): XmlSource {
  let first: AsyncIterable<Buffer | Uint8Array> | null = null;
  return {
    path: filePath,
    bytes,
    openStream,
    [Symbol.asyncIterator]() {
      if (!first) first = openStream();
      return first[Symbol.asyncIterator]();
    },
  };
}
