#!/usr/bin/env node
// Builds the UTN study site into public/utn (git ignores it) so that vite copies it to dist and the CSP plugin
// covers it. It runs by itself before `npm run build`. Nothing on the main site links to it.
// Fails if a page comes out without its noindex or closing notice, or with formula internals showing as text.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { armarSinInternet } from './sin-internet.mjs';

const aqui = path.dirname(fileURLToPath(import.meta.url));
// The panel builds into public/utn. The open source copy passes its own folder: node armar.mjs dist
const salida = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(aqui, '../../public/utn');
const fuente = path.join(aqui, 'fuente');
const lista = path.join(aqui, 'materias.json');
const SIMULTANEAS = 6;

const correr = (script, args) =>
  new Promise((resolve, reject) => {
    const hijo = spawn(process.execPath, [path.join(aqui, script), ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let errores = '';
    hijo.stderr.on('data', (d) => {
      errores += d;
    });
    hijo.on('error', reject);
    hijo.on('close', (codigo) => (codigo === 0 ? resolve() : reject(new Error(`${script} ${args[0]}: ${errores.slice(-1500)}`))));
  });

const paginas = (dir) =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) return paginas(f);
    return e.name.endsWith('.html') ? [f] : [];
  });

const revisar = (f) => {
  const t = fs.readFileSync(f, 'utf8');
  const problemas = [];
  if (!/<meta name="robots" content="noindex/.test(t)) problemas.push('sin noindex');
  // A page that is a whole window (the guest book) has no summary to warn about.
  if (!t.includes('class="aviso-final"') && !/<html[^>]*class="pantalla"/.test(t)) problemas.push('sin aviso final');
  const visible = t.replace(/<(script|style|textarea|pre|code)\b[\s\S]*?<\/\1>/g, ' ').replace(/<[^<>]*>/g, ' ');
  if (/"\/>|&quot;\/&gt;|<path\b/.test(visible)) problemas.push('código de una fórmula a la vista');
  return problemas.map((p) => `${path.relative(salida, f)}: ${p}`);
};

const materias = JSON.parse(fs.readFileSync(lista, 'utf8'));
fs.rmSync(salida, { recursive: true, force: true });
const pendientes = materias.map((m) => m.slug);
await Promise.all(
  Array.from({ length: SIMULTANEAS }, async () => {
    while (pendientes.length) {
      const slug = pendientes.shift();
      await correr('construir.mjs', [path.join(fuente, slug), salida]);
    }
  }),
);
await correr('hub.mjs', [lista, fuente, salida]);

// The list of subjects and pages the service accepts.
const generador = path.join(aqui, 'generar-paginas.mjs');
if (fs.existsSync(generador)) (await import(pathToFileURL(generador).href)).generarPaginas();

// Reading without internet: what each subject needs, and the service worker that answers from it (scope /utn/).
armarSinInternet(salida, materias);
fs.copyFileSync(path.join(aqui, 'plantilla', 'sw.js'), path.join(salida, 'sw.js'));

// The bank's own PDF reader (banco.js): pdf.js, asked for only when a PDF is opened. The version goes in the folder's
// name, so a browser never mixes a cached file of the last one. Besides the two scripts, what it needs to draw any page:
// the decoders of scanned pages, the standard fonts, the maps of Asian text and the colour profiles.
const pdfjs = path.dirname(path.dirname(createRequire(import.meta.url).resolve('pdfjs-dist/build/pdf.min.mjs')));
const VERSION_PDFJS = JSON.parse(fs.readFileSync(path.join(pdfjs, 'package.json'), 'utf8')).version;
const destinoPdfjs = path.join(salida, '_', `pdfjs-${VERSION_PDFJS}`);
fs.mkdirSync(destinoPdfjs, { recursive: true });
for (const f of ['pdf.min.mjs', 'pdf.worker.min.mjs']) fs.copyFileSync(path.join(pdfjs, 'build', f), path.join(destinoPdfjs, f));
for (const d of ['wasm', 'standard_fonts', 'cmaps', 'iccs']) fs.cpSync(path.join(pdfjs, d), path.join(destinoPdfjs, d), { recursive: true });
fs.copyFileSync(path.join(pdfjs, 'LICENSE'), path.join(destinoPdfjs, 'LICENSE'));
if (!fs.readFileSync(path.join(aqui, 'plantilla', 'banco.js'), 'utf8').includes(`'pdfjs-${VERSION_PDFJS}/'`)) {
  console.error(`banco.js pide otra versión de pdf.js que la instalada (${VERSION_PDFJS}): cambiá PDFJS en banco.js.`);
  process.exit(1);
}

const todas = paginas(salida);

// Each page asks for its CSS and JS with the file's hash (`_/utn.css?v=…`). GitHub Pages lets a browser keep any file
// for 10 minutes: without this, a new page with the CSS of the last deploy came out broken until it expired. The
// service worker looks up saved files without the query, so reading without internet is not affected.
const versiones = new Map();
const version = (rel) => {
  if (!versiones.has(rel)) {
    const f = path.join(salida, '_', rel);
    versiones.set(rel, fs.existsSync(f) ? createHash('sha256').update(fs.readFileSync(f)).digest('hex').slice(0, 10) : '');
  }
  return versiones.get(rel);
};
for (const f of todas) {
  const t = fs.readFileSync(f, 'utf8');
  const v = t.replace(/((?:href|src)="(?:[^"?#]*\/)?_\/)([^"?#]+\.(?:css|js|mjs))"/g, (todo, antes, rel) => {
    const h = version(rel);
    return h ? `${antes}${rel}?v=${h}"` : todo;
  });
  if (v !== t) fs.writeFileSync(f, v);
}

const problemas = todas.flatMap(revisar);
// Pages the emergency protocol and the bank depend on. Proposals may only sit in an exam page, behind the protocol.
const obligatorias = ['banco.html', 'privacidad.html', ...materias.map((m) => path.join(m.slug, 'emergencia.html'))];
for (const f of obligatorias) if (!fs.existsSync(path.join(salida, f))) problemas.push(`${f}: falta`);
for (const f of todas) {
  if (!fs.readFileSync(f, 'utf8').includes('em-propuesta')) continue;
  if (!/^ej-/.test(path.basename(f))) problemas.push(`${path.relative(salida, f)}: propuesta fuera de la página de un examen`);
}
if (problemas.length) {
  console.error(`Apuntes UTN con problemas:\n${problemas.slice(0, 30).join('\n')}`);
  process.exit(1);
}
console.log(`Apuntes UTN: ${materias.length} materias, ${todas.length} páginas.`);
