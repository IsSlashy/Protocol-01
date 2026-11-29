/**
 * The local backup medium of the private balance (SPEC-DELTA 9 backups, M19): the vault writes its sealed snapshot
 * here BEFORE every irreversible step and refuses the step when the write fails. One medium object is handed to the
 * core; the user picks its target once, in the setup dialog:
 * - "file": a file the user picks through the File System Access API (this computer or a USB drive), rewritten at
 *   each change and read back by the vault's restore test; its handle is kept in IndexedDB and its permission asked
 *   again at unlock;
 * - "download": a file download at each change, where the picker does not exist. The page cannot read it back by
 *   itself, so the vault's restore test passes only once the user picks the saved file back (readBack, phase 1c
 *   2026-10-07: "Save a fresh backup"); until then the core's unbacked-value rule (X14) applies.
 * Before a target is chosen every write fails, so nothing irreversible can happen without a backup.
 */
import type { BackupMedium } from "@protocol-01/pool-core/envelope";
import type { RawStore } from "@/envelope-runtime/lib/v2/live/idbStore";

export type MediumTarget = "file" | "download";

const CHOICE_KEY = "v2:backup-target";
const HANDLE_KEY = "v2:backup-handle";

/**
 * The backup file's name (founder 2026-10-07): what it is, the day it was written, and its own extension. Its content
 * is the vault sealed under a key of the 24 words, so it looks unreadable on purpose (the setup dialog says so).
 */
export function backupFileName(at: Date = new Date()): string {
  const two = (n: number) => String(n).padStart(2, "0");
  return `styx-private-backup-${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}.styx`;
}

interface WritableLike {
  write(data: Blob | BufferSource): Promise<void>;
  close(): Promise<void>;
}
interface FileHandleLike {
  createWritable(): Promise<WritableLike>;
  getFile(): Promise<Blob>;
  queryPermission?(o: { mode: "readwrite" }): Promise<PermissionState>;
  requestPermission?(o: { mode: "readwrite" }): Promise<PermissionState>;
}
type PickerWindow = { showSaveFilePicker?: (o: { suggestedName: string }) => Promise<FileHandleLike> };

export interface ChosenMedium extends BackupMedium {
  target(): MediumTarget | null;
  /** the targets this browser offers, with their i18n label keys */
  offers(): { id: MediumTarget; label: string }[];
  /** pick a target (opens the file picker for "file"; call from a click) */
  choose(t: MediumTarget): Promise<void>;
  /** restore the saved choice at unlock (asks the file permission again; call from a click) */
  resume(): Promise<boolean>;
  /** download medium: the saved file the user picked back, what the restore test reads (kept in memory only) */
  readBack(blob: Uint8Array): void;
}

export function chosenMedium(store: RawStore, win: (PickerWindow & Partial<Window>) | null = typeof window === "undefined" ? null : (window as PickerWindow & Window)): ChosenMedium {
  let target: MediumTarget | null = null;
  let handle: FileHandleLike | null = null;
  let pickedBack: Uint8Array | null = null;

  function download(blob: Uint8Array) {
    const doc = win?.document;
    if (!doc || typeof URL.createObjectURL !== "function") throw new Error("no download in this browser");
    const url = URL.createObjectURL(new Blob([blob.slice().buffer], { type: "application/octet-stream" }));
    const a = doc.createElement("a");
    a.href = url;
    a.download = backupFileName();
    doc.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  }

  return {
    id: "local",
    kind: "local",
    target: () => target,
    offers() {
      const out: { id: MediumTarget; label: string }[] = [];
      if (win?.showSaveFilePicker) out.push({ id: "file", label: "v2.setup.mediumFile" });
      if (win?.document) out.push({ id: "download", label: "v2.setup.mediumDownload" });
      return out;
    },
    async choose(t) {
      if (t === "file") {
        if (!win?.showSaveFilePicker) throw new Error("no file picker in this browser");
        handle = await win.showSaveFilePicker({ suggestedName: backupFileName() });
        await store.putAny(HANDLE_KEY, handle);
      }
      target = t;
      await store.putAny(CHOICE_KEY, t);
    },
    async resume() {
      const t = (await store.getAny(CHOICE_KEY)) as MediumTarget | undefined;
      if (t === "download") return (target = "download"), true;
      if (t !== "file") return false;
      const h = (await store.getAny(HANDLE_KEY)) as FileHandleLike | undefined;
      if (!h) return false;
      const state = (await h.queryPermission?.({ mode: "readwrite" })) ?? "granted";
      if (state !== "granted" && (await h.requestPermission?.({ mode: "readwrite" })) !== "granted") return false;
      handle = h;
      target = "file";
      return true;
    },
    async write(blob) {
      if (target === "file" && handle) {
        const w = await handle.createWritable();
        await w.write(blob.slice());
        await w.close();
        return;
      }
      if (target === "download") return download(blob);
      throw new Error("no backup medium chosen yet");
    },
    readBack(blob) {
      pickedBack = blob.slice();
    },
    async read() {
      if (target === "download") return pickedBack;
      if (target !== "file" || !handle) return null;
      return new Uint8Array(await (await handle.getFile()).arrayBuffer());
    },
  };
}

/** True when a target was chosen on this device before (without asking any permission). */
export async function hasChosenMedium(store: RawStore): Promise<boolean> {
  const t = await store.getAny(CHOICE_KEY);
  return t === "file" || t === "download";
}
