import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

// The release has immutable ESM URLs even when DSH reloads the plugin in the same process.
// Copy only the local dependency graph. Modules still sit one directory below the package root.
export function packageMemoryCore(pkgDir) {
  const source = path.join(pkgDir, 'src');
  const graph = new Map();
  function visit(file) {
    const id = path.relative(source, file).split(path.sep).join('/');
    if (id.startsWith('../') || path.isAbsolute(id)) throw new Error('memory-core dependency outside src: ' + id);
    if (graph.has(id)) return;
    const content = fs.readFileSync(file, 'utf8').replace(/\.js\?rev=memfix-[a-f0-9]+(?=['"])/gu, '.js');
    graph.set(id, content);
    const imports = /(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s*)['"](\.\.?\/[^'"]+)['"]/gmu;
    for (const match of content.matchAll(imports)) visit(path.resolve(path.dirname(file), match[1]));
  }
  visit(path.join(source, 'memory-card.js'));
  const digest = createHash('sha256');
  for (const id of [...graph.keys()].sort()) digest.update(JSON.stringify([id, graph.get(id)]));
  const name = 'memory-core-' + digest.digest('hex').slice(0, 20);
  const dest = path.join(pkgDir, name);
  for (const [id, content] of graph) {
    const file = path.join(dest, id);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  // The bridge and plugin now resolve the same graph within a process.
  fs.writeFileSync(path.join(source, 'memory-card.js'), "export * from '../" + name + "/memory-card.js';\n");
  fs.writeFileSync(path.join(pkgDir, 'plugins/surfcore/lib/memory-engine.js'),
    "export * from '../../../" + name + "/memory-card.js';\n");
  return { name, modules: graph.size };
}
