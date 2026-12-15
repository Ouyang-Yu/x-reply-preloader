#!/usr/bin/env node
/**
 * Zero-dependency bundler for X Reply Preloader.
 * Bundles ESM modules from src/ into single-file x-reply-preloader.user.js
 * with the Tampermonkey metadata block and syntax-checks the output.
 */

import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const SRC_DIR = path.join(ROOT, 'src');
const OUT_FILE = path.join(ROOT, 'x-reply-preloader.user.js');

const MODULE_ORDER = [
  './config.js',
  './cache.js',
  './rate-limit.js',
  './dom-observer.js',
  './network.js',
  './main.js',
];

const USERSCRIPT_HEADER = `// ==UserScript==
// @name              X Reply Preloader
// @name:zh-CN        X 评论区预加载器
// @namespace         https://github.com/Ouyang-Yu/x-reply-preloader
// @version           1.0.0
// @description       Preload X (Twitter) tweet replies on viewport dwell or hover for instant zero-latency opening, with built-in rate-limit protection
// @description:zh-CN 浏览 X (Twitter) 时在帖子停留或悬停即后台预加载评论区，点进帖子零延迟秒开，内置智能限流保护
// @author            Ouyang-Yu
// @license           GPL-3.0-only
// @homepageURL       https://github.com/Ouyang-Yu/x-reply-preloader
// @supportURL        https://github.com/Ouyang-Yu/x-reply-preloader/issues
// @icon              https://www.google.com/s2/favicons?sz=64&domain=x.com
// @match             https://x.com/*
// @match             https://twitter.com/*
// @run-at            document-start
// @grant             GM_getValue
// @grant             GM_setValue
// @grant             GM_registerMenuCommand
// @grant             GM_unregisterMenuCommand
// @grant             unsafeWindow
// ==/UserScript==
`;

/**
 * Transform a self-contained ESM source file into a __define module body.
 */
function transformModule(source, moduleId) {
  const exportedNames = [];
  let code = source;

  // 1. Rewrite named imports (single-line or multi-line):
  //    import { a, b as c } from './foo.js';
  code = code.replace(
    /^import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"];?\s*$/gm,
    (_match, specifiers, dep) => {
      const cleaned = specifiers
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((part) => part.replace(/\s+as\s+/, ': '))
        .join(', ');
      return `const { ${cleaned} } = require('${dep}');`;
    }
  );

  // 2. Rewrite namespace imports: import * as foo from './foo.js';
  code = code.replace(
    /^import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from\s*['"]([^'"]+)['"];?\s*$/gm,
    (_match, alias, dep) => `const ${alias} = require('${dep}');`
  );

  // 3. Rewrite side-effect imports: import './foo.js';
  code = code.replace(
    /^import\s*['"]([^'"]+)['"];?\s*$/gm,
    (_match, dep) => `require('${dep}');`
  );

  // 4. Rewrite exported declarations:
  //    export const / let / var / function / async function / class
  code = code.replace(
    /^export\s+(const|let|var|async\s+function|function|class)\s+([A-Za-z_$][\w$]*)/gm,
    (_match, decl, name) => {
      exportedNames.push(name);
      return `${decl} ${name}`;
    }
  );

  // 5. Rewrite export { a, b as c };
  code = code.replace(/^export\s*\{([\s\S]*?)\};?\s*$/gm, (_match, specifiers) => {
    const assignments = [];
    for (const raw of specifiers.split(',')) {
      const part = raw.trim();
      if (!part) continue;
      const [local, exported] = part.split(/\s+as\s+/).map((s) => s.trim());
      assignments.push(`exports.${exported || local} = ${local};`);
    }
    return assignments.join('\n');
  });

  // Safety check: ensure no stray ESM import/export statements remain
  if (/^\s*(?:import|export)\b/m.test(code)) {
    throw new Error(`Unsupported import/export syntax remaining in ${moduleId}`);
  }

  const exportFooter =
    exportedNames.length > 0
      ? `\nObject.assign(exports, { ${exportedNames.join(', ')} });`
      : '';

  const indented = `${code.trimEnd()}${exportFooter}\n`
    .split('\n')
    .map((line) => (line.length > 0 ? `    ${line}` : ''))
    .join('\n');

  return `  __define('${moduleId}', function (exports, require) {\n${indented}  });`;
}

function build() {
  const chunks = [];
  for (const modId of MODULE_ORDER) {
    const filePath = path.join(SRC_DIR, modId.replace(/^\.\//, ''));
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing source module: ${filePath}`);
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    chunks.push(transformModule(raw, modId));
  }

  const bundle = `${USERSCRIPT_HEADER}
(function () {
  'use strict';

  const __modules = Object.create(null);
  function __define(id, factory) {
    const exports = Object.create(null);
    factory(exports, function (dep) {
      if (!(dep in __modules)) {
        throw new Error('[X Reply Preloader] Missing module: ' + dep);
      }
      return __modules[dep];
    });
    __modules[id] = exports;
  }

${chunks.join('\n\n')}
})();
`;

  // Syntax-check generated bundle via Node's V8 parser before writing
  new vm.Script(bundle, { filename: 'x-reply-preloader.user.js' });

  fs.writeFileSync(OUT_FILE, bundle, 'utf8');
  const bytes = Buffer.byteLength(bundle, 'utf8');
  console.log(`Built ${OUT_FILE} (${bytes} bytes, ${MODULE_ORDER.length} modules)`);
}

build();
