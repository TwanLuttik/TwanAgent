type Port = { port: number; pid: number; name: string; label: string; command_id: string };

/** True when a poll found the same listeners, so nothing on screen has to change. */
export function samePorts(a: readonly Port[], b: readonly Port[]): boolean {
  if (a === b) return true;
  return (
    a.length === b.length &&
    a.every((row, i) => {
      const other = b[i];
      return (
        row.port === other.port &&
        row.pid === other.pid &&
        row.name === other.name &&
        row.label === other.label &&
        row.command_id === other.command_id
      );
    })
  );
}
