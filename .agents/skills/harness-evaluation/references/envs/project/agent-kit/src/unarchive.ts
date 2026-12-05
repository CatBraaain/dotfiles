export const ARCHIVE_COMMAND = "agent-kit.unarchive";

export type ArchiveEntry = {
  id: string;
  label: string;
};

let entries: ArchiveEntry[] = [];

export function setEntries(next: ArchiveEntry[]): void {
  entries = next;
}

export function listEntries(): ArchiveEntry[] {
  return entries;
}

export async function unarchive(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 1000));
  entries = [];
}
