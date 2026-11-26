export function quoteFileCommandArgument(value: string, platform = process.platform): string {
  return platform === "win32" ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`;
}

export function fileDeliveryCommand(scriptPath: string): string {
  return `${process.platform === "win32" ? "& " : ""}${quoteFileCommandArgument(process.execPath)} ${quoteFileCommandArgument(scriptPath)}`;
}
