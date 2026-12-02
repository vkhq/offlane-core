// The main process needs to know a few things about each tool: which
// toolkits it requires, so it can refuse to run a job whose toolkit is
// missing; what it needs of macOS, so it can say why it can't run; and its name, the kinds of file it accepts (and whether only one) and
// the program it waits for, so the launcher can offer it for a file. The manifest says so.
// But a manifest also imports the tool's icon, which is React, and React has
// no place in the main process. So, for the main build only, this loader
// reduces each src/tools/<group>/<id>/manifest.ts to those:
//
//   export default { id: "compress-video", name: "Compress Video",
//     requires: ["media"], accepts: ["video"] };
//
// They must therefore be literals; anything else stops the build, rather
// than leaving a tool unchecked.
module.exports = function manifestRequires(source) {
  const fail = (message) =>
    this.emitError(new Error(`${this.resourcePath}: ${message}`));

  /** A quoted string, or undefined without one. */
  const string = (key) => {
    const match = new RegExp(
      `\\b${key}:\\s*(['"])((?:\\\\.|(?!\\1).)*)\\1`,
    ).exec(source);
    if (match) return match[2].replace(/\\(.)/g, '$1');
    if (new RegExp(`\\b${key}\\s*:`).test(source)) {
      fail(`${key} must be a quoted string`);
    }
    return undefined;
  };

  /** A literal list of quoted words; empty without one. */
  const list = (key) => {
    const match = new RegExp(`\\b${key}:\\s*\\[([^\\]]*)\\]`).exec(source);
    if (!match) {
      if (new RegExp(`\\b${key}\\s*:`).test(source)) {
        fail(`${key} must be a literal list`);
      }
      return [];
    }
    const items = match[1]
      .replace(/\/\/.*$/gm, '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
      .map((item) => /^(['"])([\w-]+)\1$/.exec(item)?.[2]);
    if (items.every(Boolean)) return items;
    fail(`${key} must be a list of quoted words`);
    return [];
  };

  const id = string('id');
  const name = string('name');
  if (!id || !name) {
    fail('no literal id or name');
    return 'export default {};';
  }
  const reduced = {
    id,
    name,
    requires: list('requires'),
    needs: list('needs'),
    accepts: list('accepts'),
    enabledBy: string('enabledBy'),
    oneFile: /\boneFile:\s*true\b/.test(source) || undefined,
  };
  return `export default ${JSON.stringify(reduced)};\n`;
};
