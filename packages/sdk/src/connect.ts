import { EndpointResolver, NodeClient, NodeError, normalizeNodeURL } from "@adalin/lattice-client";
import {
  accountFromPrivateKey,
  bytesToHex,
  cidV1DagCbor,
  decodeCanonicalLatticeState,
  decodeDagCbor,
  encodeDagCbor,
  generatePrivateKey,
  hexToBytes,
  signTransactionBody,
  transactionPayload,
  type Action,
  type DagCborValue,
  type TransactionBody,
} from "@adalin/lattice-core";
import {
  HTTPTransactionSubmitter,
  SponsorClient,
  SponsorError,
  SubmissionError,
  type StoreStatus,
  type StoreVolume,
  type SponsorWork,
} from "@adalin/lattice-relay";
import {
  BatchingVolumeTransport,
  HTTPVolumeTransport,
  VolumeClient,
  type VerifiedVolume,
} from "@adalin/lattice-volumes";
import { fileReader, unlessAborted } from "./file.js";
import { findShares } from "./share-search.js";
import { HEADER_VOLUME_BYTES, tipChooser, type Source } from "./tip.js";

export { ReadError, type ReadFailure } from "./tip.js";

type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>;
type Payload = ReturnType<typeof transactionPayload>;

/** What a write or upload is doing, for `onProgress`. */
export type Progress =
  | {
      /** Grinding a sponsor's work: `shares` found of the `sharesNeeded` it asks. */
      readonly stage: "work";
      readonly sponsor: string;
      readonly hashes: number;
      readonly shares: number;
      readonly sharesNeeded: number;
    }
  | { readonly stage: "submit"; readonly transactionCID?: string }
  | { readonly stage: "confirm"; readonly transactionCID: string }
  | { readonly stage: "store"; readonly sponsor: string; readonly root: string };

export interface ConnectOptions {
  /** The chain's path, as `Nexus/testnet/rsvp`. */
  readonly chain: string;
  /**
   * A node's public read URL, or several, of different operators. The first
   * must host the chain and take writes (public submit); all are read from.
   * URLs are compared once normalized (case, trailing slash, default port),
   * and a URL given twice counts once; two URLs of one operator still count
   * as two, so give one URL per operator.
   */
  readonly node: string | readonly string[];
  /**
   * More public read URLs to read files from, after `node`'s: any node's, of
   * any chain, since a file is checked by CID whoever serves it.
   */
  readonly mirrors?: readonly string[];
  /**
   * How many of the nodes must hold a tip before it is read: by default 2
   * when several are given (a read fails `disagree` when fewer agree, as when
   * all but one are unreachable), 1 with one node, which then chooses the
   * tip alone.
   */
  readonly minAgree?: number;
  /**
   * The CID of the chain's genesis block, as the app ships it: every tip read
   * is walked back to it and refused unless each block links to the one
   * before by the header rules (see the README). Without it or `checkpoint`,
   * the tip is not checked against any history. Give one of the two.
   */
  readonly genesis?: string;
  /**
   * The CID of a later block of the chain, as the app ships it, to walk back
   * to instead of genesis: reads must descend from it. Ship a recent one
   * with each release; a tip too far past it fails `tooFar`.
   */
  readonly checkpoint?: string;
  /**
   * The most blocks one read walks back, and 4 KiB of Volumes for each,
   * before failing `tooFar`. Default: 2,000 (8 MiB).
   */
  readonly maxHeaders?: number;
  /**
   * lattice-sponsor URLs, tried in order, that pay fees and store files for
   * proof of work. A URL given twice counts once; two URLs of one sponsor
   * count as two, so give one each.
   */
  readonly sponsors?: readonly string[];
  /**
   * Look for more hosts of this chain when those given cannot serve a file
   * or store as many copies as asked. The nodes find hosts by their public
   * announcements; each may store files too, at `<its URL>/sponsor`. Hosts
   * found are strangers, used for files only: never to read or write the
   * chain. Default: false.
   */
  readonly discover?: boolean;
  /**
   * The writer's Ed25519 private key (32 bytes or 64 hex digits). Default: a
   * key made on first use and kept in `localStorage` under `storageKey`.
   */
  readonly key?: Uint8Array | string;
  /** The `localStorage` name of the kept key. Default: `lattice-sdk/key/<chain>`. */
  readonly storageKey?: string;
  /** The most a write without sponsors pays from the key's own balance. Default: 10. */
  readonly maxFee?: bigint;
  /** How long a write waits to be in a block before failing `notConfirmed`. Default: 15 minutes. */
  readonly confirmTimeoutMilliseconds?: number;
  readonly onProgress?: (progress: Progress) => void;
  /** Web Workers to grind in; 0 grinds on this thread. Default: all cores but one. */
  readonly workers?: number;
  /** Stops every read and write of this chain. */
  readonly signal?: AbortSignal;
  readonly fetch?: Fetch;
}

export interface Entry {
  readonly key: string;
  readonly value: string;
}

export interface Chain {
  readonly chain: string;
  /** The writer's address. */
  readonly address: string;
  /**
   * The value under `key` at the tip (see `connect`). The block, its state
   * and every trie node are checked against their CIDs, so the answer is
   * that block's. The tip's history is checked only with `genesis` or
   * `checkpoint`, and no browser check makes a block's state honest: on a
   * chain whose blocks carry little work, any one node can make a block
   * that links to real history and holds any state. Several nodes guard
   * against that: fewer than `minAgree` cannot get a block read.
   */
  get(key: string, options?: { readonly signal?: AbortSignal }): Promise<string | undefined>;
  /** The records whose keys start with `prefix`, in key order: at most `limit` (default 100). Read as `get` reads. */
  list(
    prefix?: string,
    options?: { readonly limit?: number; readonly signal?: AbortSignal },
  ): Promise<Entry[]>;
  /** Writes `value` under `key`; resolves once the node shows the write in a block. */
  set(
    key: string,
    value: string,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly transactionCID: string }>;
  /**
   * Stores `data` with `copies` of the sponsors (default 1), each paid in
   * work, and resolves to its root CID. Each keeps it until its operator
   * takes it down. Fails `sponsorUnavailable` when fewer store it; asked
   * again, it pays only for the copies still missing.
   */
  put(
    data: Uint8Array | Blob,
    options?: {
      readonly type?: string;
      readonly copies?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<string>;
  /**
   * Asks every sponsor whether it stores the file under `root`, and when
   * fewer than `copies` (default 1) do, reads it from the nodes as `getFile`
   * does and stores it with others until enough do. Resolves to the URLs of
   * the sponsors that say they store it: their word, not a check that they
   * serve it.
   */
  keep(
    root: string,
    options?: {
      readonly copies?: number;
      readonly maxBytes?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<string[]>;
  /**
   * The file `put` stored under `root`, with the type it was stored with,
   * read from the nodes and mirrors: the first to answer is asked first, and
   * a Volume one does not serve is read from the next. Its root and every chunk are checked
   * against their CIDs, so a holder can fail to serve it but not serve
   * other bytes. A file over `maxBytes` (default 64 MiB) is refused before
   * any chunk is fetched.
   */
  getFile(
    root: string,
    options?: { readonly maxBytes?: number; readonly signal?: AbortSignal },
  ): Promise<Blob>;
}

export type WriteFailure =
  /** No sponsor paid, and the key cannot pay the fee itself. */
  | "insufficientBalance"
  /** The chain refused the write: its policy, or the key's value changed under it. */
  | "rejected"
  /** No sponsor could take the work or sign. */
  | "sponsorUnavailable"
  /** The node, or this client's `maxFee`, would not take the transaction. */
  | "refused"
  /** Sent, but not seen in a block before `confirmTimeoutMilliseconds`. */
  | "notConfirmed";

export class WriteError extends Error {
  readonly code: WriteFailure;

  constructor(code: WriteFailure, detail?: string, cause?: unknown) {
    const plain = {
      insufficientBalance: "insufficient balance",
      rejected: "rejected by the chain's rules",
      sponsorUnavailable: "sponsor unavailable",
      refused: "refused by the node",
      notConfirmed: "not confirmed",
    }[code];
    super(detail === undefined ? plain : `${plain}: ${detail}`, { cause });
    this.name = "WriteError";
    this.code = code;
  }
}

/** Attempts of one request that the sponsor or node asks to retry. */
const ATTEMPTS = 5;
/** Work requests one payment may take before the sponsor counts as unavailable. */
const WORK_ROUNDS = 8;
/** Times one write may earn more after the sponsor answers `insufficientCredit`. */
const CREDIT_RETRIES = 3;
/** Polls for a paid upload to be pinned. */
const PIN_POLLS = 60;
const POLL_MILLISECONDS = 2_000;
const LONGEST_WAIT = 30_000;
/** How long a sponsor may take to say whether it stores a file. */
const SURVEY_MILLISECONDS = 5_000;
/** How long looking for hosts may take, and how many it takes. */
const DISCOVER_MILLISECONDS = 15_000;
const MOST_FOUND = 8;
/** How long hosts found are kept before the nodes are asked again. */
const FOUND_MILLISECONDS = 60_000;
/** How long a found sponsor may take work without crediting more of it, and take in all. */
const STALL_MILLISECONDS = 60_000;
const FOUND_STORE_MILLISECONDS = 10 * 60_000;
/** How long a found host may take to serve back a file it is to store. */
const READ_BACK_MILLISECONDS = 2 * 60_000;

function storedKey(name: string): Uint8Array {
  try {
    const kept = globalThis.localStorage?.getItem(name);
    if (kept && /^[0-9a-f]{64}$/.test(kept)) return hexToBytes(kept);
  } catch {
    // No storage here (a private window, or not a browser): the key lives in memory.
  }
  const key = generatePrivateKey();
  try {
    globalThis.localStorage?.setItem(name, bytesToHex(key));
  } catch {
    // As above.
  }
  return key;
}

/** Waits `milliseconds`, or rejects with `signal`'s reason, clearing its timer either way. */
function sleep(milliseconds: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", aborted);
    };
    const aborted = () => {
      done();
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      done();
      resolve();
    }, milliseconds);
    signal?.addEventListener("abort", aborted, { once: true });
  });
}

/** A failure to reach a server at all: fetch's network `TypeError`, or a timeout. */
function unreachable(error: unknown): boolean {
  if ((error as Error)?.name === "TimeoutError") return true;
  return (
    error instanceof TypeError && /fetch|network|load failed/i.test(error.message) // browsers' and Node's wording
  );
}

/**
 * How long to wait before trying `error`'s request again, or undefined when
 * it is not worth retrying. Retried: a busy sponsor or node (429, 503) and
 * one out of reach. A `Retry-After` is honoured up to 30 s; a longer one
 * counts as unavailable. Otherwise 1 s, doubling, up to 30 s.
 */
export function retryDelay(error: unknown, attempt: number): number | undefined {
  const status =
    error instanceof SponsorError || error instanceof SubmissionError ? error.status : undefined;
  if (!unreachable(error) && status !== 429 && status !== 503) return undefined;
  if (error instanceof SponsorError && error.refusal === "insufficientFloat") return undefined;
  if (error instanceof SponsorError && error.retryAfterMilliseconds !== undefined) {
    const wait = error.retryAfterMilliseconds;
    return Number.isFinite(wait) && wait >= 0 && wait <= LONGEST_WAIT ? wait : undefined;
  }
  return Math.min(LONGEST_WAIT, 1000 * 2 ** attempt);
}

async function patiently<T>(request: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await request();
    } catch (error) {
      signal?.throwIfAborted();
      const wait = retryDelay(error, attempt);
      if (wait === undefined || attempt + 1 >= ATTEMPTS) throw error;
      await sleep(wait, signal);
    }
  }
}

/** `patiently` for a request whose every failure is the sponsor's: an answer cut off or malformed too. */
async function ask<T>(request: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  try {
    return await patiently(request, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof SponsorError) throw error;
    throw new WriteError(
      "sponsorUnavailable",
      error instanceof Error ? error.message : undefined,
      error,
    );
  }
}

const refusal = (error: unknown) => (error instanceof SponsorError ? error.refusal : undefined);
/** The sponsor no longer knows the client token: it restarted, and its credit is gone. */
const unknownClient = (error: unknown) => /unknown client token/.test(refusal(error) ?? "");

/**
 * A file as lattice-storage lays it out, root first: one block
 * `{ type, size, bytes }` up to 1 MiB, else a root `{ type, size, chunks }`
 * naming one `{ bytes }` Volume per 1 MiB chunk.
 */
function fileVolumes(type: string, bytes: Uint8Array): StoreVolume[] {
  if (type.length > 255) throw new RangeError("a file's type is at most 255 characters");
  const volume = (value: DagCborValue): StoreVolume => {
    const block = encodeDagCbor(value);
    return storeVolume(cidV1DagCbor(block), block);
  };
  const size = BigInt(bytes.length);
  if (bytes.length <= 1 << 20) return [volume({ bytes, size, type })];
  const chunks: string[] = [];
  // Chunks alike are one Volume, stored and paid for once.
  const volumes = new Map<string, StoreVolume>();
  for (let at = 0; at < bytes.length; at += 1 << 20) {
    const chunk = volume({ bytes: bytes.subarray(at, at + (1 << 20)) });
    chunks.push(chunk.cid);
    volumes.set(chunk.cid, chunk);
  }
  return [volume({ chunks, size, type }), ...volumes.values()];
}

/** The bytes `volumes` hold, as a sponsor counts them. */
function volumeBytes(volumes: readonly StoreVolume[]): bigint {
  let size = 0;
  for (const { entries } of volumes) {
    for (const text of Object.values(entries)) {
      size += (text.length / 4) * 3 - (text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0);
    }
  }
  return BigInt(size);
}

/** A Volume of one block, as a sponsor takes it. */
const storeVolume = (cid: string, block: Uint8Array): StoreVolume => ({
  cid,
  entries: { [cid]: base64(block) },
});

function base64(bytes: Uint8Array): string {
  let text = "";
  for (let at = 0; at < bytes.length; at += 0x8000) {
    text += String.fromCharCode(...bytes.subarray(at, at + 0x8000));
  }
  return btoa(text);
}

interface TrieNode {
  readonly prefix: string;
  readonly value?: string;
  readonly children: readonly { readonly key: string; readonly rawCID: string }[];
}

/** A general-state trie node as decoded, or a thrown error when it is not one. */
function trieNode(value: unknown, cid: string): TrieNode {
  const node = value as {
    prefix?: unknown;
    value?: unknown;
    children?: unknown;
  } | null;
  const fail = () => {
    throw new Error(`${cid} is not a general-state trie node`);
  };
  if (node === null || typeof node !== "object" || !Array.isArray(node.children)) return fail();
  if (node.prefix !== undefined && typeof node.prefix !== "string") return fail();
  if (node.value !== undefined && typeof node.value !== "string") return fail();
  const children = node.children.map((entry: unknown) => {
    const child = entry as { key?: unknown; value?: { rawCID?: unknown } } | null;
    if (
      typeof child?.key !== "string" ||
      child.key === "" ||
      typeof child.value?.rawCID !== "string"
    ) {
      return fail();
    }
    return { key: child.key, rawCID: child.value.rawCID };
  });
  return {
    prefix: (node.prefix as string | undefined) ?? "",
    ...(node.value === undefined ? {} : { value: node.value as string }),
    children,
  };
}

/**
 * Reads of one general-state root (cashew's Merkle dictionary), each node
 * checked against its CID. A node inside a Volume already fetched is read
 * from it.
 */
function trie(volumes: VolumeClient, rootCID: string, signal?: AbortSignal) {
  const load = async (cid: string, within?: VerifiedVolume) => {
    const volume = within?.has(cid) ? within : await volumes.get(cid, signal);
    return { node: trieNode(decodeDagCbor(volume.bytes(cid)!), cid), volume };
  };
  // A child is filed under the first Character (grapheme cluster) of its
  // prefix, which may be several code points: the longest key that starts
  // `rest` is the one.
  const child = (node: TrieNode, rest: string) => {
    let best: { key: string; rawCID: string } | undefined;
    for (const entry of node.children) {
      if (rest.startsWith(entry.key) && entry.key.length > (best?.key.length ?? 0)) best = entry;
    }
    return best?.rawCID;
  };

  async function get(key: string): Promise<string | undefined> {
    let { node, volume } = await load(rootCID);
    let rest = key;
    while (rest.length > 0) {
      const cid = child(node, rest);
      if (cid === undefined) return undefined;
      ({ node, volume } = await load(cid, volume));
      if (!rest.startsWith(node.prefix)) return undefined;
      rest = rest.slice(node.prefix.length);
    }
    return node.value;
  }

  async function list(prefix: string, limit: number): Promise<Entry[]> {
    let { node, volume } = await load(rootCID);
    let path = "";
    let rest = prefix;
    while (rest.length > 0) {
      const cid = child(node, rest);
      if (cid === undefined) return [];
      ({ node, volume } = await load(cid, volume));
      if (rest.startsWith(node.prefix)) rest = rest.slice(node.prefix.length);
      else if (node.prefix.startsWith(rest)) rest = "";
      else return [];
      path += node.prefix;
    }
    const found: Entry[] = [];
    const walk = async (at: TrieNode, within: VerifiedVolume, key: string): Promise<void> => {
      if (found.length >= limit) return;
      if (at.value !== undefined) found.push({ key, value: at.value });
      const sorted = [...at.children].sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
      for (const entry of sorted) {
        if (found.length >= limit) return;
        const next = await load(entry.rawCID, within);
        await walk(next.node, next.volume, key + next.node.prefix);
      }
    };
    await walk(node, volume, path);
    return found;
  }

  return { get, list };
}

/**
 * A chain to read and write, as a static page can. Reads are taken at a tip
 * block and checked by CID from that block down. With `genesis` (or
 * `checkpoint`) the tip must link back to it by the header rules; with
 * several nodes, `minAgree` of them (by default two) must hold it. Otherwise
 * reads are as honest as the one node's choice of tip. Writes are signed by the visitor's key and paid for in proof of work
 * through a lattice-sponsor (or, with no sponsors, from the key's own
 * balance), one at a time.
 */
export async function connect(options: ConnectOptions): Promise<Chain> {
  const chainPath = options.chain.split("/");
  const fetch: Fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
  // A writer needs the tip as it is now, not as a cache kept it.
  const fresh: Fetch = (input, init) => fetch(input, { ...init, cache: "no-store" });
  const urls = [
    ...new Set(
      (typeof options.node === "string" ? [options.node] : options.node).map(normalizeNodeURL),
    ),
  ];
  if (urls.length === 0) throw new RangeError("node must name at least one node");
  const minAgree = options.minAgree ?? Math.min(2, urls.length);
  if (!Number.isSafeInteger(minAgree) || minAgree < 1 || minAgree > urls.length) {
    throw new RangeError("minAgree must be from 1 to the number of nodes");
  }
  if (options.genesis !== undefined && options.checkpoint !== undefined) {
    throw new RangeError("give genesis or checkpoint, not both: a walk ends at one");
  }
  const sources: Source[] = urls.map((url) => {
    const node = new NodeClient(url, chainPath, { fetch: fresh });
    const transport = new HTTPVolumeTransport(`${node.baseURL}/volumes`, { fetch });
    return {
      node,
      volumes: new VolumeClient(transport),
      headers: new VolumeClient(new BatchingVolumeTransport(transport), {
        maximumEntries: 64,
        maximumBytes: HEADER_VOLUME_BYTES,
      }),
    };
  });
  const { node } = sources[0]!;
  const fileHosts = [...new Set([...urls, ...(options.mirrors ?? []).map(normalizeNodeURL)])];
  const discover = options.discover ?? false;

  /** Hosts of this chain the nodes know of, beyond those given; kept a while when there are any. */
  let finding: Promise<string[]> | undefined;
  let foundAt = 0;
  function findHosts(signal?: AbortSignal): Promise<string[]> {
    // Every host of a chain is announced under its name; Nexus, which every node hosts, is not.
    if (!discover || chainPath.length < 2) return Promise.resolve([]);
    if (foundAt > 0 && Date.now() - foundAt > FOUND_MILLISECONDS) {
      finding = undefined;
      foundAt = 0;
    }
    finding ??= (async () => {
      const timeout = AbortSignal.timeout(DISCOVER_MILLISECONDS);
      const bounded =
        options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
      const lists = await Promise.all(
        urls.map(async (url) => {
          const root = new NodeClient(url, chainPath.slice(0, 1), { fetch: fresh });
          try {
            const resolver = new EndpointResolver(root, { fetch: fresh });
            return (await resolver.resolve(chainPath, bounded)).map((found) => found.url);
          } catch {
            return [];
          }
        }),
      );
      // One from each node in turn, so that no node's answer crowds out another's.
      const found = new Set<string>();
      for (let at = 0; at < Math.max(...lists.map((list) => list.length)); at++) {
        for (const list of lists) {
          const url = list[at];
          if (url !== undefined && !fileHosts.includes(url) && found.size < MOST_FOUND) {
            found.add(url);
          }
        }
      }
      if (found.size === 0) finding = undefined;
      else foundAt = Date.now();
      return [...found];
    })();
    return unlessAborted(finding, signal);
  }
  const readFileFrom = fileReader(fileHosts, fetch, findHosts);
  const maxHeaders = options.maxHeaders ?? 2_000;
  if (!Number.isSafeInteger(maxHeaders) || maxHeaders < 1) {
    throw new RangeError("maxHeaders must be a positive integer");
  }
  const root = options.checkpoint ?? options.genesis;
  const chooseTip = tipChooser({
    sources,
    chainPath,
    ...(root === undefined ? {} : { root }),
    maxHeaders,
    minAgree,
  });
  const submitter = new HTTPTransactionSubmitter(`${node.baseURL}/transactions`, { fetch });
  // One client each, however often its URL is given: a copy at one sponsor is one copy.
  const sponsors = [
    ...new Map(
      (options.sponsors ?? []).map((url) => {
        const sponsor = new SponsorClient(url, { fetch });
        return [sponsor.endpoint, sponsor] as const;
      }),
    ).values(),
  ];
  const privateKey =
    options.key === undefined
      ? storedKey(options.storageKey ?? `lattice-sdk/key/${options.chain}`)
      : typeof options.key === "string"
        ? hexToBytes(options.key)
        : options.key;
  const account = accountFromPrivateKey(privateKey);
  const progress = options.onProgress ?? (() => {});
  const maxFee = options.maxFee ?? 10n;
  const confirmTimeout = options.confirmTimeoutMilliseconds ?? 15 * 60_000;
  /** Each sponsor's client token, so credit left from one write pays toward the next. */
  const clients = new Map<SponsorClient, string>();
  /** Writes run one after another: each reads the nonce and values the last one left. */
  let writes: Promise<unknown> = Promise.resolve();
  const oneAtATime = <T>(signal: AbortSignal | undefined, write: () => Promise<T>): Promise<T> => {
    // A write aborted while it waited its turn ends without running.
    const turn = () => {
      signal?.throwIfAborted();
      return write();
    };
    const next = writes.then(turn, turn);
    writes = next.catch(() => {});
    return next;
  };
  const signalFor = (signal?: AbortSignal) => {
    const signals = [options.signal, signal].filter((s): s is AbortSignal => s !== undefined);
    return signals.length < 2 ? signals[0] : AbortSignal.any(signals);
  };

  // The node must host the chain.
  await node.chainInfo(options.signal);

  /**
   * `read` of the general state at the tip, through each node that holds
   * it in turn until one answers: one node down or slow (each request has
   * its timeout) does not fail the read.
   */
  async function atTip<T>(
    read: (reads: ReturnType<typeof trie>) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const tip = await chooseTip(signal);
    let failure: unknown;
    for (const { volumes } of tip.holders) {
      try {
        const post = await volumes.get(tip.block.postStateCID, signal);
        const general = decodeCanonicalLatticeState(post.rootBytes()).generalStateCID;
        return await read(trie(volumes, general, signal));
      } catch (error) {
        signal?.throwIfAborted();
        failure = error;
      }
    }
    throw failure;
  }

  async function nextNonce(signal?: AbortSignal): Promise<{ nonce: bigint; balance: bigint }> {
    try {
      return await node.account(account.address, signal);
    } catch (error) {
      // An account no transaction has touched yet.
      if (error instanceof NodeError && error.status === 404) return { nonce: 0n, balance: 0n };
      throw error;
    }
  }

  /**
   * Grinds `sponsor`'s work for `request` until `paid` says the shares cover
   * it, over at most `WORK_ROUNDS` work requests.
   */
  async function earn(
    sponsor: SponsorClient,
    request: { readonly chain: string; readonly store?: string },
    paid: (credit: bigint, work: SponsorWork) => Promise<boolean> | boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    let hashes = 0;
    let shares = 0;
    let forgotten = false;
    for (let round = 0; round < WORK_ROUNDS; round++) {
      const client = clients.get(sponsor);
      let work: SponsorWork;
      try {
        work = await ask(
          () =>
            sponsor.requestWork(
              { ...request, ...(client === undefined ? {} : { client }) },
              signal,
            ),
          signal,
        );
      } catch (error) {
        // A restarted sponsor: start again with a new token, once.
        if (!unknownClient(error) || client === undefined || forgotten) throw error;
        clients.delete(sponsor);
        forgotten = true;
        continue;
      }
      clients.set(sponsor, work.client);
      const report = () =>
        progress({
          stage: "work",
          sponsor: sponsor.endpoint,
          hashes,
          shares,
          sharesNeeded: Number(work.sharesForFee),
        });
      report();
      search: for await (const nonce of findShares(work, {
        ...(options.workers === undefined ? {} : { workers: options.workers }),
        ...(signal === undefined ? {} : { signal }),
        onHashes: (count) => {
          hashes += count;
          report();
        },
      })) {
        let credit: bigint;
        try {
          ({ credit } = await ask(
            () => sponsor.submitShare(work.assignment, nonce, signal),
            signal,
          ));
        } catch (error) {
          // The template's block is gone: work on the new one.
          if (refusal(error) === "unknownAssignment" || refusal(error) === "expired") break search;
          if (refusal(error) === "duplicateShare") {
            // Credited before, its answer lost: it may have been the last one needed.
            if (await paid(0n, work)) return work.client;
            continue;
          }
          throw error;
        }
        shares += 1;
        report();
        if (await paid(credit, work)) return work.client;
      }
    }
    throw new WriteError("sponsorUnavailable", `no credit after ${WORK_ROUNDS} rounds of work`);
  }

  /** A sponsor that refused, is out of reach, or gave no credit: another may do. */
  const unavailable = (error: unknown) =>
    error instanceof SponsorError ||
    unreachable(error) ||
    (error instanceof WriteError && error.code === "sponsorUnavailable");

  /**
   * `attempt` at each sponsor in turn, until one does not fail as
   * unavailable. Any other error is thrown as it is.
   */
  async function viaSponsors<T>(attempt: (sponsor: SponsorClient) => Promise<T>): Promise<T> {
    let last: unknown;
    for (const sponsor of sponsors) {
      try {
        return await attempt(sponsor);
      } catch (error) {
        if (!unavailable(error)) throw error;
        last = error;
      }
    }
    throw new WriteError(
      "sponsorUnavailable",
      last instanceof Error ? last.message : "no sponsor given",
      last,
    );
  }

  /** The body co-signed by `sponsor`, its fee paid in work. */
  async function sponsored(sponsor: SponsorClient, draft: TransactionBody, signal?: AbortSignal) {
    const feePaid = (credit: bigint, work: SponsorWork) => credit >= work.fee;
    let client = await earn(sponsor, { chain: options.chain }, feePaid, signal);
    for (let retry = 0; ; retry++) {
      try {
        return await patiently(() => sponsor.sponsorTransaction(client, draft, 0n, signal), signal);
      } catch (error) {
        const restarted = unknownClient(error);
        if ((refusal(error) !== "insufficientCredit" && !restarted) || retry >= CREDIT_RETRIES) {
          throw error;
        }
        // Short of the fee, or a restarted sponsor that forgot the credit: earn it again.
        if (restarted) clients.delete(sponsor);
        client = await earn(sponsor, { chain: options.chain }, feePaid, signal);
      }
    }
  }

  /** Submits `payload`; the transaction's CID, or a plain error. */
  async function submit(
    payload: Payload,
    byOwnBalance: boolean,
    signal?: AbortSignal,
  ): Promise<string> {
    try {
      return (await patiently(() => submitter.submit(payload, signal), signal)).transactionCID;
    } catch (error) {
      if (!(error instanceof SubmissionError)) throw error;
      const reason = error.refusal ?? `HTTP ${error.status}`;
      if (error.reason === "invalidState") throw new WriteError("rejected", reason, error);
      if (error.reason === "insufficientFunds") {
        // Unsponsored, the key cannot pay; sponsored, the sponsor's float cannot.
        throw new WriteError(
          byOwnBalance ? "insufficientBalance" : "sponsorUnavailable",
          reason,
          error,
        );
      }
      if (error.status === 404 && error.reason === undefined) {
        throw new WriteError(
          "refused",
          "the node takes no transactions (public submit is off)",
          error,
        );
      }
      throw new WriteError("refused", reason, error);
    }
  }

  /**
   * Resolves once the node shows `transactionCID` in a block of its chain,
   * sending it again while the node does not know it; fails `notConfirmed`
   * past the deadline.
   */
  async function confirm(
    transactionCID: string,
    payload: Payload,
    byOwnBalance: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    progress({ stage: "confirm", transactionCID });
    const deadline = Date.now() + confirmTimeout;
    while (Date.now() < deadline) {
      await sleep(Math.min(POLL_MILLISECONDS, Math.max(0, deadline - Date.now())), signal);
      try {
        if ((await node.transaction(transactionCID, signal)).blockHeight !== undefined) return;
      } catch (error) {
        signal?.throwIfAborted();
        if (!(error instanceof NodeError && error.status === 404)) continue;
        await submit(payload, byOwnBalance, signal);
      }
    }
    throw new WriteError(
      "notConfirmed",
      `${transactionCID} was not in a block after ${confirmTimeout} ms`,
    );
  }

  async function set(key: string, value: string, signal?: AbortSignal) {
    const [old, { nonce, balance }] = await Promise.all([
      atTip((reads) => reads.get(key), signal),
      nextNonce(signal),
    ]);
    // The chain checks the value being replaced: a write states it.
    const action: Action = {
      key,
      ...(old === undefined ? {} : { oldValue: old }),
      newValue: value,
    };
    const draft: TransactionBody = {
      accountActions: [],
      actions: [action],
      depositActions: [],
      receiptActions: [],
      withdrawalActions: [],
      signers: [account.address],
      nonce,
      chainPath,
    };
    const signed = (body: TransactionBody, signatures: Readonly<{ [key: string]: string }>) => {
      const { publicKey, signature } = signTransactionBody(body, privateKey);
      return transactionPayload({ ...signatures, [publicKey]: signature }, body);
    };
    const byOwnBalance = sponsors.length === 0;
    let sent: { payload: Payload; transactionCID: string };
    if (byOwnBalance) {
      // The node's fee floor as it is now: it is its policy, and may change.
      const fee = (await node.chainInfo(signal)).minRelayFee ?? 1n;
      if (fee > maxFee) {
        throw new WriteError("refused", `the node's fee floor ${fee} is above maxFee ${maxFee}`);
      }
      if (balance < fee) {
        throw new WriteError(
          "insufficientBalance",
          `${account.address} holds ${balance} and the fee is ${fee}; give sponsors to pay in work`,
        );
      }
      const payload = signed(
        { ...draft, accountActions: [{ owner: account.address, delta: -fee }] },
        {},
      );
      progress({ stage: "submit" });
      sent = { payload, transactionCID: await submit(payload, true, signal) };
    } else {
      // A sponsor whose float cannot cover the fee at the node gives way to the next.
      sent = await viaSponsors(async (sponsor) => {
        const { body, signatures } = await sponsored(sponsor, draft, signal);
        const payload = signed(body, signatures);
        progress({ stage: "submit" });
        return { payload, transactionCID: await submit(payload, false, signal) };
      });
    }
    await confirm(sent.transactionCID, sent.payload, byOwnBalance, signal);
    return { transactionCID: sent.transactionCID };
  }

  /**
   * Resolves once `sponsor` stores the file `volumes` make up, `size` bytes
   * in all, paid for in work. `limits` are for a sponsor
   * nobody vouches for: it may not charge for more than the file, and
   * `credited` is told what each share brought it to.
   */
  async function storeAt(
    sponsor: SponsorClient,
    root: string,
    volumes: readonly StoreVolume[],
    size: bigint,
    signal?: AbortSignal,
    limits?: { readonly credited: (bytes: bigint) => void },
  ): Promise<void> {
    progress({ stage: "store", sponsor: sponsor.endpoint, root });
    const status = () => ask(() => sponsor.storeStatus(root, signal), signal);
    let held: StoreStatus;
    try {
      held = await ask(() => sponsor.store(root, volumes, signal), signal);
    } catch (error) {
      // Stored already, or an upload cut short: go on from where it is.
      if (!/root already uploaded/.test(refusal(error) ?? "")) throw error;
      held = await status();
      // Anyone may have uploaded this root, and listed less than the file.
      if (held.bytes < size) {
        throw new WriteError("sponsorUnavailable", "it was given this root without the whole file");
      }
    }
    if (held.stored) return;
    if (held.credit < held.bytes) {
      if (limits !== undefined && held.bytes > size) {
        throw new WriteError("sponsorUnavailable", "it charges for more than the file");
      }
      const priced = Object.keys(held.needed);
      const chain = priced.includes(options.chain) ? options.chain : priced[0];
      if (chain === undefined) throw new WriteError("sponsorUnavailable", "it sells no storage");
      const paid = async () => {
        const { credit } = await status();
        limits?.credited(credit);
        return credit >= held.bytes;
      };
      try {
        await earn(sponsor, { chain, store: root }, paid, signal);
      } catch (error) {
        // Paid all the same, if an answer was lost or someone else finished paying.
        signal?.throwIfAborted();
        if (!unavailable(error) || !(await paid().catch(() => false))) throw error;
      }
    }
    // Paid: the sponsor pins it on its node.
    for (let poll = 0; poll < PIN_POLLS; poll++) {
      if ((await status()).stored) return;
      await sleep(POLL_MILLISECONDS, signal);
    }
    throw new WriteError("sponsorUnavailable", "paid, but the sponsor did not pin it");
  }

  /** `signal`, or `milliseconds` from now. */
  const within = (milliseconds: number, signal?: AbortSignal) => {
    const timeout = AbortSignal.timeout(milliseconds);
    return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
  };

  interface Survey {
    /** The sponsors asked, those that did not answer last. */
    readonly asked: readonly SponsorClient[];
    /** The bytes each that stores the file has of it. */
    readonly stored: ReadonlyMap<SponsorClient, bigint>;
  }

  /** What each of `asked` says of `root`, asked once. */
  async function survey(
    root: string,
    asked: readonly SponsorClient[],
    signal?: AbortSignal,
  ): Promise<Survey> {
    const stored = new Map<SponsorClient, bigint>();
    const silent = new Set<SponsorClient>();
    await Promise.all(
      asked.map(async (sponsor) => {
        try {
          const status = await sponsor.storeStatus(root, within(SURVEY_MILLISECONDS, signal));
          if (status.stored) stored.set(sponsor, status.bytes);
        } catch (error) {
          // A 404 is an answer: it does not store it.
          if (!(error instanceof SponsorError && error.status === 404)) silent.add(sponsor);
        }
      }),
    );
    signal?.throwIfAborted();
    return {
      asked: [
        ...asked.filter((sponsor) => !silent.has(sponsor)),
        ...asked.filter((sponsor) => silent.has(sponsor)),
      ],
      stored,
    };
  }

  /** A sponsor of a host nobody vouches for, and that host's public read URL. */
  interface FoundSponsor {
    readonly url: string;
    readonly sponsor: SponsorClient;
    readonly address?: string;
  }

  const termsOf = (sponsor: SponsorClient, signal?: AbortSignal) =>
    sponsor.terms(within(SURVEY_MILLISECONDS, signal)).catch(() => undefined);

  /** Sponsors not given that sell storage, at `/sponsor` of the hosts given and found. */
  async function findSponsors(signal?: AbortSignal): Promise<FoundSponsor[]> {
    if (!discover) return [];
    const found = await Promise.all(
      [...fileHosts, ...(await findHosts(signal))].map(async (url) => {
        const sponsor = new SponsorClient(`${url}/sponsor`, { fetch });
        if (sponsors.some(({ endpoint }) => endpoint === sponsor.endpoint)) return [];
        const terms = await termsOf(sponsor, signal);
        if (!terms?.storesFiles) return [];
        const { address } = terms;
        return [{ url, sponsor, ...(address === undefined ? {} : { address }) }];
      }),
    );
    signal?.throwIfAborted();
    return found.flat();
  }

  /**
   * `storeAt` a found sponsor, unless it says it stores the file already,
   * and then the whole file read back from its host: its word alone counts
   * for nothing. It gets only so long, and no more work than the file costs.
   */
  async function storeAtFound(
    { url, sponsor }: FoundSponsor,
    claimed: boolean,
    root: string,
    volumes: readonly StoreVolume[],
    size: bigint,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!claimed) {
      const stalled = new AbortController();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const wait = () => {
        clearTimeout(timer);
        timer = setTimeout(
          () => stalled.abort(new WriteError("sponsorUnavailable", "it credits no work")),
          STALL_MILLISECONDS,
        );
      };
      let most = 0n;
      const bounded = AbortSignal.any([within(FOUND_STORE_MILLISECONDS, signal), stalled.signal]);
      wait();
      try {
        await storeAt(sponsor, root, volumes, size, bounded, {
          credited: (credit) => {
            if (credit >= size) clearTimeout(timer);
            else if (credit > most) wait();
            if (credit > most) most = credit;
          },
        });
      } finally {
        clearTimeout(timer);
      }
    }
    try {
      const most = Number(size);
      await fileReader([url], fresh)(root, most, within(READ_BACK_MILLISECONDS, signal));
    } catch (error) {
      signal?.throwIfAborted();
      throw new WriteError("sponsorUnavailable", `${url} does not serve the file`, error);
    }
  }

  /**
   * Stores a file with the sponsors given, in order but those that did not
   * answer the survey last, and then with found ones, until `copies` hold
   * it: all that do.
   */
  async function storeCopies(
    root: string,
    volumes: readonly StoreVolume[],
    copies: number,
    given: Survey,
    signal?: AbortSignal,
  ): Promise<SponsorClient[]> {
    const size = volumeBytes(volumes);
    const whole = ({ stored }: Survey, sponsor: SponsorClient) =>
      (stored.get(sponsor) ?? -1n) >= size;
    const holding = given.asked.filter((sponsor) => whole(given, sponsor));
    let last: unknown;
    /** Whether `store` made `sponsor` a holder; not, when it is unavailable. */
    const add = async (sponsor: SponsorClient, store: () => Promise<void>) => {
      try {
        await store();
        holding.push(sponsor);
        return true;
      } catch (error) {
        signal?.throwIfAborted();
        if (!unavailable(error)) throw error;
        last = error;
        return false;
      }
    };
    for (const sponsor of given.asked) {
      if (holding.length >= copies) return holding;
      if (whole(given, sponsor)) continue;
      await add(sponsor, () => storeAt(sponsor, root, volumes, size, signal));
    }
    if (holding.length >= copies) return holding;

    const found = await findSponsors(signal);
    if (found.length > 0) {
      // A sponsor reached at another URL is the copy it was, where it tells its address.
      const addresses = new Set(
        (await Promise.all(holding.map((sponsor) => termsOf(sponsor, signal)))).map(
          (terms) => terms?.address,
        ),
      );
      const theirs = await survey(
        root,
        found.map(({ sponsor }) => sponsor),
        signal,
      );
      // Copies there already first: they cost nothing.
      const asked = theirs.asked.map((sponsor) => found.find((one) => one.sponsor === sponsor)!);
      const claims = ({ sponsor }: FoundSponsor) => whole(theirs, sponsor);
      for (const one of [...asked.filter(claims), ...asked.filter((one) => !claims(one))]) {
        if (holding.length >= copies) break;
        if (one.address !== undefined && addresses.has(one.address)) continue;
        const store = () => storeAtFound(one, claims(one), root, volumes, size, signal);
        if (await add(one.sponsor, store)) addresses.add(one.address);
      }
      signal?.throwIfAborted();
      if (holding.length >= copies) return holding;
    }
    const none = discover ? "no sponsor found" : "no sponsor given";
    throw new WriteError(
      "sponsorUnavailable",
      `${holding.length} of ${copies} copies of ${root} stored: ${last instanceof Error ? last.message : none}`,
      last,
    );
  }

  async function put(
    data: Uint8Array | Blob,
    type: string | undefined,
    copies: number,
    signal?: AbortSignal,
  ) {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(await data.arrayBuffer());
    const volumes = fileVolumes(
      type ?? ((data instanceof Uint8Array ? "" : data.type) || "application/octet-stream"),
      bytes,
    );
    const root = volumes[0]!.cid;
    await storeCopies(root, volumes, copies, await survey(root, sponsors, signal), signal);
    return root;
  }

  async function keep(root: string, copies: number, maxBytes: number, signal?: AbortSignal) {
    const given = await survey(root, sponsors, signal);
    let holders = [...given.stored.keys()];
    if (holders.length < copies) {
      // The Volumes as they are stored, so the file keeps its root however it was laid out.
      const volumes = new Map<string, StoreVolume>();
      await readFileFrom(root, maxBytes, signal, (cid, block) =>
        volumes.set(cid, storeVolume(cid, block)),
      );
      holders = await storeCopies(root, [...volumes.values()], copies, given, signal);
    }
    const found = holders.filter((sponsor) => !sponsors.includes(sponsor));
    return [...sponsors.filter((sponsor) => holders.includes(sponsor)), ...found].map(
      ({ endpoint }) => endpoint,
    );
  }

  const checkMaxBytes = (maxBytes: number) => {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
      throw new RangeError("maxBytes must be a non-negative integer");
    }
  };
  /** More copies than sponsors is a mistake in the call; no sponsors at all fails as it always has. */
  const checkCopies = (copies: number) => {
    const most = discover ? Infinity : Math.max(1, sponsors.length);
    if (!Number.isSafeInteger(copies) || copies < 1 || copies > most) {
      throw new RangeError("copies must be from 1 to the number of sponsors");
    }
  };

  return {
    chain: options.chain,
    address: account.address,

    async get(key, { signal } = {}) {
      return atTip((reads) => reads.get(key), signalFor(signal));
    },

    async list(prefix = "", { limit = 100, signal } = {}) {
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new RangeError("limit must be a positive integer");
      }
      return atTip((reads) => reads.list(prefix, limit), signalFor(signal));
    },

    set(key, value, { signal } = {}) {
      const combined = signalFor(signal);
      return oneAtATime(combined, () => set(key, value, combined));
    },

    async put(data, { type, copies = 1, signal } = {}) {
      checkCopies(copies);
      const combined = signalFor(signal);
      return oneAtATime(combined, () => put(data, type, copies, combined));
    },

    async keep(root, { copies = 1, maxBytes = 64 << 20, signal } = {}) {
      checkCopies(copies);
      checkMaxBytes(maxBytes);
      const combined = signalFor(signal);
      return oneAtATime(combined, () => keep(root, copies, maxBytes, combined));
    },

    async getFile(root, { maxBytes = 64 << 20, signal } = {}) {
      checkMaxBytes(maxBytes);
      const combined = signalFor(signal);
      return readFileFrom(root, maxBytes, combined);
    },
  };
}
