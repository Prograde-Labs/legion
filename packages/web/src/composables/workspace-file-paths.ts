export function parentPath(path: string): string {
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';
}

export function under(path: string, ancestor: string) {
  return path === ancestor || path.startsWith(`${ancestor}/`);
}

export function displayFilePath(path: string) {
  return (
    '"' +
    Array.from(path, (c) =>
      c === '"' || c === '\\'
        ? '\\' + c
        : /^[!-~]$/.test(c)
          ? c
          : `\\u{${c.codePointAt(0)!.toString(16)}}`,
    ).join('') +
    '"'
  );
}
