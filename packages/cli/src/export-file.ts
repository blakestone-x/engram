import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, fchmodSync, lstatSync, openSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export class InvalidExportDestination extends Error {
  constructor() {
    super("Export output must be a regular file, not a linked file or directory.");
  }
}

/** Keep the previous bundle until a complete sibling file can replace it. */
export function writeExportFile(target: string, contents: string): void {
  const previous = lstatSync(target, { throwIfNoEntry: false });
  if (previous) {
    // Replacing the path must not silently split a link or bypass a read-only file.
    if (!previous.isFile() || previous.nlink > 1) throw new InvalidExportDestination();
    accessSync(target, constants.W_OK);
  }

  const temporary = join(dirname(target), `.engram-export-${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  let replaced = false;
  try {
    try {
      writeFileSync(fd, contents, "utf8");
      if (previous && process.platform !== "win32") fchmodSync(fd, previous.mode & 0o777);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, target);
    replaced = true;
  } finally {
    if (!replaced) {
      try { unlinkSync(temporary); } catch { /* Preserve the original failure. */ }
    }
  }
}
