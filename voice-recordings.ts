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

async function lookUpDraft(recordingId: number): Promise<VoiceDraft | null> {
  const database = await openDatabase();
  try {
    return parseVoiceDraft(await result(database.transaction(STORE).objectStore(STORE).get([recordingId, META])));
  } finally {
    database.close();
  }
}

// The draft a recording belongs to, or null when Cloudroom's store does not say. The transcript waits for this answer,
// so a stuck database counts as "no answer".
export function readVoiceDraft(recordingId: number): Promise<VoiceDraft | null> {
  return Promise.race([
    lookUpDraft(recordingId).catch(() => null),
    new Promise<null>((resolve) => setTimeout(resolve, LOOKUP_TIMEOUT_MS, null)),
  ]);
}
