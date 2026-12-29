import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const template = path.join(root, 'tools/templates/studio.html');
const target = path.join(root, 'editor/studio.html');
let html;
try { html = fs.readFileSync(template, 'utf8'); } catch (error) { if (error.code === 'ENOENT') throw new Error('Missing Studio template: ' + template); throw error; }
fs.writeFileSync(target, html);
console.log('Studio entry generated from its standalone template.');

