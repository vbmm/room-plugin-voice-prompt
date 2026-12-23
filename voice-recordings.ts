import { parseVoiceDraft, type VoiceDraft } from "./lib";

// Cloudroom's own store of voice recordings. It keeps each one, with the draft it belongs to, until its text is
// delivered: audio chunks under [recordingId, n] and { draftScope } under [recordingId, -1].
const DATABASE = "cloudroom-voice";
const STORE = "recordings";
const META = -1;
const LOOKUP_TIMEOUT_MS = 2_000;

function result<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function openDatabase(): Promise<IDBDatabase> {
  const request = indexedDB.open(DATABASE);
  // The database does not exist yet. Only Cloudroom can create it with its object store, so leave nothing behind.
  request.onupgradeneeded = () => request.transaction?.abort();
  return result(request);
}

async function lookUpDraft(recordingId: number | null): Promise<VoiceDraft | null> {
  const database = await openDatabase();
  try {
    const store = () => database.transaction(STORE).objectStore(STORE);
    let id = recordingId;
    if (id === null) {
      const keys = await result(store().getAllKeys());
      const ids = new Set(keys.map((key) => (Array.isArray(key) ? key[0] : key)));
      const [only] = ids;
      if (ids.size !== 1 || typeof only !== "number") return null;
      id = only;
    }
    return parseVoiceDraft(await result(store().get([id, META])));
  } finally {
    database.close();
  }
}

// The draft a recording belongs to, or null when Cloudroom's store does not say. Without an id, the answer is certain
// only while there is a single recording. The transcript waits for this answer, so a stuck database counts as "no answer".
export function readVoiceDraft(recordingId: number | null): Promise<VoiceDraft | null> {
  return Promise.race([
    lookUpDraft(recordingId).catch(() => null),
    new Promise<null>((resolve) => setTimeout(resolve, LOOKUP_TIMEOUT_MS, null)),
  ]);
}
