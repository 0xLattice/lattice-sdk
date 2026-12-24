import { decodeDagCbor, isStandardCID, type DagCborValue } from "@adalin/lattice-core";
import {
  HTTPVolumeTransport,
  VolumeClient,
  VolumeError,
  VolumeTransportError,
  type HTTPVolumeTransportOptions,
  type VolumeLimits,
} from "@adalin/lattice-volumes";

/** A file's chunk size in lattice-storage's layout. */
export const CHUNK_BYTES = 1 << 20;
/** The longest media type a file root may carry. */
const MAX_TYPE_LENGTH = 255;
/** Chunks fetched at once. */
const CHUNKS_IN_FLIGHT = 4;
/**
 * What one Volume of a file may hold: one block, a chunk or a root, of at
 * most 1 MiB and its encoding. A client reading files holds its transport
 * to this, so no Volume is buffered past it.
 */
const FILE_VOLUME_LIMITS: VolumeLimits = {
  maximumEntries: 1,
  maximumBytes: CHUNK_BYTES + 4096,
};

type Fields = { readonly [key: string]: DagCborValue };

/** The map a Volume's root block holds, with exactly `keys`; else undefined. */
function exactly(value: DagCborValue, keys: readonly string[]): Fields | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  if (value instanceof Uint8Array) return undefined;
  const present = Object.keys(value).sort();
  return present.length === keys.length && [...keys].sort().every((key, i) => key === present[i])
    ? (value as Fields)
    : undefined;
}

/**
 * The file named by `root` in lattice-storage's layout: one block
 * `{ type, size, bytes }`, or a root `{ type, size, chunks }` naming one
 * `{ bytes }` Volume per 1 MiB chunk. `volumes` must be held to
 * `FILE_VOLUME_LIMITS`. The root is checked, and its size held to
 * `maxBytes`, before any chunk is fetched; every chunk is checked against
 * its CID, its place and its length. A chunk that fails stops the others.
 * `onVolume` is given each checked Volume's block, as it is stored.
 */
async function readFile(
  volumes: Pick<VolumeClient, "get">,
  root: string,
  maxBytes: number,
  signal?: AbortSignal,
  onVolume: (cid: string, block: Uint8Array) => void = () => {},
): Promise<Blob> {
  const fail = (why: string): never => {
    throw new Error(`${root} is not a file: ${why}`);
  };
  const block = (await volumes.get(root, signal)).rootBytes();
  const value = decodeDagCbor(block);
  const fields =
    exactly(value, ["type", "size", "bytes"]) ?? exactly(value, ["type", "size", "chunks"]);
  if (fields === undefined) return fail("its root is not { type, size, bytes | chunks }");
  const { type, size } = fields;
  if (typeof type !== "string" || type.length > MAX_TYPE_LENGTH) return fail("bad type");
  if (typeof size !== "bigint" || size < 0n) return fail("bad size");
  if (size > BigInt(maxBytes)) {
    throw new RangeError(`${root} holds ${size} bytes, more than maxBytes ${maxBytes}`);
  }
  const length = Number(size);

  if (fields.bytes !== undefined) {
    const { bytes } = fields;
    if (!(bytes instanceof Uint8Array) || bytes.length !== length || length > CHUNK_BYTES) {
      return fail("a one-block file is its size, at most 1 MiB");
    }
    onVolume(root, block);
    return new Blob([new Uint8Array(bytes)], { type });
  }

  const { chunks } = fields;
  if (
    !Array.isArray(chunks) ||
    chunks.length !== Math.ceil(length / CHUNK_BYTES) ||
    !chunks.every((cid) => typeof cid === "string" && isStandardCID(cid))
  ) {
    return fail("its chunks do not cover its size");
  }
  onVolume(root, block);
  const bytes = new Uint8Array(length);
  const stop = new AbortController();
  const chunkSignal = signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal]);
  const read = async (index: number) => {
    const cid = chunks[index] as string;
    const volume = await volumes.get(cid, chunkSignal);
    const chunk = exactly(decodeDagCbor(volume.rootBytes()), ["bytes"]);
    const expected = Math.min(CHUNK_BYTES, length - index * CHUNK_BYTES);
    if (!(chunk?.bytes instanceof Uint8Array) || chunk.bytes.length !== expected) {
      return fail(`chunk ${index} (${cid}) is not ${expected} bytes`);
    }
    bytes.set(chunk.bytes, index * CHUNK_BYTES);
    onVolume(cid, volume.rootBytes());
  };
  for (let at = 0; at < chunks.length; at += CHUNKS_IN_FLIGHT) {
    const batch: Promise<void>[] = [];
    for (let index = at; index < Math.min(chunks.length, at + CHUNKS_IN_FLIGHT); index++) {
      batch.push(
        read(index).catch((error: unknown) => {
          stop.abort(error);
          throw error;
        }),
      );
    }
    await Promise.all(batch);
  }
  return new Blob([bytes], { type });
}

/** `wait`, or `signal`'s reason as soon as it aborts. */
export async function unlessAborted<T>(wait: Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  let abort = () => {};
  try {
    return await Promise.race([
      wait,
      new Promise<never>((_, reject) => {
        abort = () => reject(signal!.reason);
        signal?.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    signal?.removeEventListener("abort", abort);
  }
}

/** How long a host may take to say it is up before the others go first. */
const PROBE_MILLISECONDS = 5_000;

/**
 * `readFile` from any of the hosts at `urls`, public read URLs: a CID proves
 * the bytes, so which host serves them matters only for speed. The hosts are
 * asked for their health once, at the first read, and tried in the order
 * they answer. A Volume one host does not serve is read from the next, and
 * that host is asked last for the rest of the file; one that failed other
 * than by not having it, or being busy, is asked last from then on.
 *
 * `findMore` names more hosts. It is asked only when none of `urls` serves a
 * Volume, and those it names come after them.
 */
export function fileReader(
  urls: readonly string[],
  fetch: NonNullable<HTTPVolumeTransportOptions["fetch"]>,
  findMore: (signal?: AbortSignal) => Promise<readonly string[]> = async () => [],
) {
  const host = (url: string, found: boolean) => ({
    url,
    volumes: new VolumeClient(
      new HTTPVolumeTransport(`${url}/volumes`, { fetch, limits: FILE_VOLUME_LIMITS }),
      FILE_VOLUME_LIMITS,
    ),
    /** Named by `findMore`, not the caller. */
    found,
    /** Its place among the hosts that answered the probe. */
    answered: Infinity,
    /** Its place among the hosts that failed, the last to fail being last; 0 for none. */
    failed: 0,
  });
  type Host = ReturnType<typeof host>;
  const hosts = urls.map((url) => host(url, false));
  let answers = 0;
  let failures = 0;
  const probe = async (host: Host) => {
    const response = await fetch(`${host.url}/health`, {
      cache: "no-store",
      // A found host must not send this somewhere of its choosing.
      redirect: "error",
      signal: AbortSignal.timeout(PROBE_MILLISECONDS),
    });
    void response.body?.cancel().catch(() => {});
    if (!response.ok) throw new Error(`${host.url} is not healthy`);
    host.answered = ++answers;
  };
  /** Resolves at the first answer, which is enough to start; with none, the order given stands. */
  const firstAnswer = (some: readonly Host[]) => Promise.any(some.map(probe)).catch(() => {});
  let probed: Promise<unknown> | undefined;
  const inOrder = (some: readonly Host[]) =>
    [...some].sort(
      (a, b) =>
        Number(a.found) - Number(b.found) || a.failed - b.failed || a.answered - b.answered || 0,
    );
  const known = new Set(urls);
  let foundProbed: Promise<unknown> = Promise.resolve();
  /** Takes in the hosts `findMore` names that are new here, once one of them answers. */
  const more = async (signal?: AbortSignal) => {
    const fresh = (await findMore(signal)).filter((url) => !known.has(url));
    if (fresh.length > 0) {
      for (const url of fresh) known.add(url);
      const added = fresh.map((url) => host(url, true));
      foundProbed = Promise.all([foundProbed, firstAnswer(added).then(() => hosts.push(...added))]);
    }
    // Those another read is still taking in are waited for too.
    await unlessAborted(foundProbed, signal);
  };

  return async (
    root: string,
    maxBytes: number,
    signal?: AbortSignal,
    onVolume?: (cid: string, block: Uint8Array) => void,
  ): Promise<Blob> => {
    if (urls.length > 1) await unlessAborted((probed ??= firstAnswer([...hosts])), signal);
    const mine = inOrder(hosts);
    const get = async (cid: string, chunkSignal?: AbortSignal) => {
      let failure: unknown;
      const tried = new Set<Host>();
      const next = async () => {
        const untried = () => mine.find((host) => !tried.has(host));
        const known = untried();
        if (known !== undefined) return known;
        await more(chunkSignal);
        mine.push(...inOrder(hosts.filter((host) => !mine.includes(host))));
        return untried();
      };
      for (let host = await next(); host !== undefined; host = await next()) {
        tried.add(host);
        try {
          return await host.volumes.get(cid, chunkSignal);
        } catch (error) {
          chunkSignal?.throwIfAborted();
          const absent = error instanceof VolumeError && error.code === "not-found";
          const busy =
            error instanceof VolumeTransportError && (error.status === 429 || error.status === 503);
          mine.splice(mine.indexOf(host), 1);
          mine.push(host);
          if (!absent && !busy) host.failed = ++failures;
          // A host that broke says more than one that has no copy.
          if (failure === undefined || !absent) failure = error;
        }
      }
      throw failure;
    };
    return readFile({ get }, root, maxBytes, signal, onVolume);
  };
}
