'use strict';

const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const results = [];

async function testPkg(name, fn) {
  const t0 = performance.now();
  try {
    await fn();
    const ms = (performance.now() - t0).toFixed(1);
    results.push({ name, ok: true, ms });
    console.log(`  [PASS] ${name} (${ms} ms)`);
  } catch (err) {
    const ms = (performance.now() - t0).toFixed(1);
    results.push({ name, ok: false, ms, error: err && err.stack ? err.stack : String(err) });
    console.error(`  [FAIL] ${name} (${ms} ms): ${err && err.message ? err.message : err}`);
  }
}

async function main() {
  console.log(`Running real-world npm matrix on ${process.release ? process.release.name : 'runtime'} ${process.version} (${process.arch})`);

  // 1. lodash
  await testPkg('lodash', () => {
    const _ = require('lodash');
    assert.deepStrictEqual(_.chunk([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]]);
    assert.strictEqual(_.camelCase('Foo Bar Baz'), 'fooBarBaz');
    assert.deepStrictEqual(_.uniqBy([{ id: 1 }, { id: 2 }, { id: 1 }], 'id'), [{ id: 1 }, { id: 2 }]);
    assert.deepStrictEqual(_.merge({ a: { b: 1 } }, { a: { c: 2 } }), { a: { b: 1, c: 2 } });
  });

  // 2. semver
  await testPkg('semver', () => {
    const semver = require('semver');
    assert.strictEqual(semver.valid('1.2.3-alpha.1'), '1.2.3-alpha.1');
    assert.strictEqual(semver.gt('2.0.0', '1.9.9'), true);
    assert.strictEqual(semver.satisfies('1.5.2', '^1.2.0'), true);
    assert.strictEqual(semver.maxSatisfying(['1.0.0', '1.4.2', '2.0.0'], '^1.0.0'), '1.4.2');
  });

  // 3. zod
  await testPkg('zod', () => {
    const { z } = require('zod');
    const User = z.object({
      id: z.number().int().positive(),
      name: z.string().min(2),
      tags: z.array(z.string()).default([]),
    });
    const parsed = User.parse({ id: 42, name: 'cork' });
    assert.deepStrictEqual(parsed, { id: 42, name: 'cork', tags: [] });
    const bad = User.safeParse({ id: -1, name: 'a' });
    assert.strictEqual(bad.success, false);
  });

  // 4. commander
  await testPkg('commander', () => {
    const { Command } = require('commander');
    const program = new Command();
    program
      .exitOverride()
      .option('-p, --port <number>', 'port', '3000')
      .option('-v, --verbose', 'verbose')
      .argument('<entry>', 'entry file');
    program.parse(['node', 'cli.js', '--port', '8080', '-v', 'app.js']);
    assert.strictEqual(program.opts().port, '8080');
    assert.strictEqual(program.opts().verbose, true);
    assert.deepStrictEqual(program.args, ['app.js']);
  });

  // 5. yargs
  await testPkg('yargs', () => {
    const yargs = require('yargs/yargs');
    const argv = yargs(['serve', '--port=9090', '--host', '127.0.0.1', '-d'])
      .option('port', { type: 'number' })
      .option('host', { type: 'string' })
      .option('d', { alias: 'debug', type: 'boolean' })
      .parseSync();
    assert.strictEqual(argv.port, 9090);
    assert.strictEqual(argv.host, '127.0.0.1');
    assert.strictEqual(argv.debug, true);
    assert.deepStrictEqual(argv._, ['serve']);
  });

  // 6. chalk (ESM-only v5!)
  await testPkg('chalk (ESM)', async () => {
    const { Chalk } = await import('chalk');
    const c = new Chalk({ level: 3 });
    const styled = c.bold.green('cork');
    assert.ok(styled.includes('cork'));
    assert.ok(styled.includes('\x1b['), 'expected ANSI escape sequence');
  });

  // 7. cookie
  await testPkg('cookie', () => {
    const cookie = require('cookie');
    const parsed = cookie.parse('sid=abc123; theme=dark');
    assert.deepStrictEqual({ ...parsed }, { sid: 'abc123', theme: 'dark' });
    const ser = cookie.serialize('sid', 'xyz', { httpOnly: true, path: '/' });
    assert.strictEqual(ser, 'sid=xyz; Path=/; HttpOnly');
  });

  // 8. acorn
  await testPkg('acorn', () => {
    const acorn = require('acorn');
    const ast = acorn.parse('export const add = (a, b) => a + b;', { ecmaVersion: 2022, sourceType: 'module' });
    assert.strictEqual(ast.type, 'Program');
    assert.strictEqual(ast.body[0].type, 'ExportNamedDeclaration');
  });

  // 9. terser
  await testPkg('terser', async () => {
    const { minify } = require('terser');
    const out = await minify('function add(first, second) { const sum = first + second; return sum; } console.log(add(1, 2));');
    assert.ok(out.code && out.code.length > 0 && out.code.length < 70, `unexpected minified code: ${out.code}`);
  });

  // 10. yaml
  await testPkg('yaml', () => {
    const YAML = require('yaml');
    const doc = YAML.parse('name: cork\narch:\n  - x86_64\n  - x32\n');
    assert.deepStrictEqual(doc, { name: 'cork', arch: ['x86_64', 'x32'] });
    const str = YAML.stringify(doc);
    assert.ok(str.includes('name: cork'));
  });

  // 11. marked (ESM/CJS)
  await testPkg('marked', async () => {
    const { marked } = await import('marked');
    const html = marked.parse('# Hello Cork\n\n*one* and **two**');
    assert.ok(html.includes('<h1>Hello Cork</h1>'));
    assert.ok(html.includes('<em>one</em>'));
    assert.ok(html.includes('<strong>two</strong>'));
  });

  // 12. typescript (transpile + typecheck)
  await testPkg('typescript', () => {
    const ts = require('typescript');
    const res = ts.transpileModule('export const greet = (name: string): string => `hi ${name}`;', {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
    });
    assert.ok(res.outputText.includes('exports.greet'));
    // Also run typechecker on a tiny temp file
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cork-ts-'));
    const file = path.join(tmpDir, 'index.ts');
    fs.writeFileSync(file, 'const x: number = 42;\nexport const y: number = x + 1;\n');
    const prog = ts.createProgram([file], { noEmit: true, strict: true, skipLibCheck: true });
    const diags = ts.getPreEmitDiagnostics(prog);
    fs.rmSync(tmpDir, { recursive: true, force: true });
    assert.strictEqual(diags.length, 0, `unexpected TS diagnostics: ${diags.map(d => d.messageText).join('; ')}`);
  });

  // 13. express + body-parser + axios
  await testPkg('express + body-parser + axios', async () => {
    const express = require('express');
    const bodyParser = require('body-parser');
    const axios = require('axios');
    const app = express();
    app.use(bodyParser.json());
    app.get('/ping', (req, res) => res.json({ pong: true, q: req.query.q }));
    app.post('/echo', (req, res) => res.status(201).json({ received: req.body }));

    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;
    try {
      const r1 = await axios.get(`http://127.0.0.1:${port}/ping?q=cork`);
      assert.strictEqual(r1.status, 200);
      assert.deepStrictEqual(r1.data, { pong: true, q: 'cork' });

      const r2 = await axios.post(`http://127.0.0.1:${port}/echo`, { hello: 'world', n: 32 });
      assert.strictEqual(r2.status, 201);
      assert.deepStrictEqual(r2.data, { received: { hello: 'world', n: 32 } });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // 14. koa
  await testPkg('koa', async () => {
    const Koa = require('koa');
    const app = new Koa();
    app.use(async (ctx, next) => {
      ctx.set('X-Runtime', 'cork');
      await next();
    });
    app.use(async (ctx) => {
      ctx.body = { ok: true, path: ctx.path };
    });
    const server = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const port = server.address().port;
    try {
      const data = await new Promise((resolve, reject) => {
        http.get(`http://127.0.0.1:${port}/koa-test`, (res) => {
          let body = '';
          res.on('data', (c) => (body += c));
          res.on('end', () => resolve({ status: res.statusCode, header: res.headers['x-runtime'], json: JSON.parse(body) }));
        }).on('error', reject);
      });
      assert.strictEqual(data.status, 200);
      assert.strictEqual(data.header, 'cork');
      assert.deepStrictEqual(data.json, { ok: true, path: '/koa-test' });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  // 15. ws (WebSocket server & client)
  await testPkg('ws', async () => {
    const { WebSocketServer, WebSocket } = require('ws');
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise((resolve) => wss.once('listening', resolve));
    const port = wss.address().port;
    wss.on('connection', (socket) => {
      socket.on('message', (msg) => socket.send(`echo:${msg.toString()}`));
    });
    try {
      const reply = await new Promise((resolve, reject) => {
        const client = new WebSocket(`ws://127.0.0.1:${port}`);
        client.on('open', () => client.send('hello-cork'));
        client.on('message', (data) => {
          client.close();
          resolve(data.toString());
        });
        client.on('error', reject);
      });
      assert.strictEqual(reply, 'echo:hello-cork');
    } finally {
      await new Promise((resolve) => wss.close(resolve));
    }
  });

  const passed = results.filter((r) => r.ok).length;
  const failed = results.filter((r) => !r.ok);
  console.log(`\nSummary: ${passed}/${results.length} passed, ${failed.length} failed`);
  if (failed.length > 0) {
    console.error('\n--- Failure details ---');
    for (const f of failed) {
      console.error(`\n[${f.name}]\n${f.error}`);
    }
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
