import { requireOptionalNativeModule } from "expo";
import type * as FS from "expo-file-system";
import { memoryDisk, type UsageDisk } from "../client/usage";

function load(): typeof FS | null {
  try {
    // Loaded here so a build without the module still opens.
    return requireOptionalNativeModule("FileSystem") ? (require("expo-file-system") as typeof FS) : null;
  } catch {
    return null;
  }
}

function fileDisk({ Directory, File, Paths }: typeof FS): UsageDisk {
  // The cache folder stays out of backups, and the system may empty it.
  const dir = () => new Directory(Paths.cache, "usage");
  return {
    read(name) {
      const f = new File(dir(), name);
      return f.exists && f.size < 8_000_000 ? f.textSync() : null;
    },
    write(name, text) {
      const d = dir();
      d.create({ intermediates: true, idempotent: true });
      // A torn write fails to parse later and is simply fetched again.
      const f = new File(d, name);
      if (!f.exists) f.create();
      f.writeSync(text);
    },
    clear() {
      const d = dir();
      if (d.exists) d.delete();
    },
  };
}

const fs = load();
export const usageDisk: UsageDisk = fs ? fileDisk(fs) : memoryDisk();

export function clearUsageDisk() {
  try {
    usageDisk.clear();
  } catch {}
}
