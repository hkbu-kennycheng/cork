'use strict';
const assert = require('assert');
const crypto = require('crypto');
const zlib = require('zlib');
const dns = require('dns');
const net = require('net');
const http = require('http');
const tls = require('tls');
const https = require('https');
const fs = require('fs');

const h = crypto.createHash('sha256').update('hello').digest('hex');
assert.strictEqual(h, '2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824');
const mac = crypto.createHmac('sha256', 'hmac-test-key').update('msg').digest('hex');
assert.strictEqual(mac.length, 64);
const dk = crypto.pbkdf2Sync('pass', 'salt', 100, 16, 'sha256');
assert.strictEqual(dk.length, 16);
const key = crypto.randomBytes(32);
const iv = crypto.randomBytes(12);
const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
const ct = Buffer.concat([cipher.update('cork-gcm-payload'), cipher.final()]);
const tag = cipher.getAuthTag();
const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
decipher.setAuthTag(tag);
assert.strictEqual(Buffer.concat([decipher.update(ct), decipher.final()]).toString(), 'cork-gcm-payload');
console.log('[PASS] crypto');

const src = Buffer.from('Cork x32 zlib test payload '.repeat(10));
const gz = zlib.gzipSync(src);
assert.strictEqual(gz[0], 0x1f);
assert.strictEqual(gz[1], 0x8b);
assert.strictEqual(zlib.gunzipSync(gz).toString(), src.toString());
assert.strictEqual(zlib.inflateSync(zlib.deflateSync(src)).toString(), src.toString());
console.log('[PASS] zlib');

async function runAsync() {
  await new Promise((resolve, reject) => {
    dns.lookup('127.0.0.1', (err, addr, family) => {
      if (err) return reject(err);
      assert.strictEqual(addr, '127.0.0.1');
      assert.strictEqual(family, 4);
      resolve();
    });
  });
  const loc = await dns.promises.lookup('localhost');
  assert.ok(loc.address === '127.0.0.1' || loc.address === '::1');
  console.log('[PASS] dns');

  await new Promise((resolve, reject) => {
    const srv = net.createServer((sock) => {
      sock.on('data', (d) => { sock.end('echo:' + d.toString()); srv.close(); });
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const cli = net.connect(srv.address().port, '127.0.0.1', () => cli.write('ping'));
      let out = '';
      cli.on('data', (d) => { out += d.toString(); });
      cli.on('end', () => { assert.strictEqual(out, 'echo:ping'); resolve(); });
      cli.on('error', reject);
    });
  });
  console.log('[PASS] net');

  await new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c.toString(); });
      req.on('end', () => {
        if (req.url === '/chunked') {
          res.writeHead(200, { 'Content-Type': 'text/plain' });
          res.write('hello ');
          res.end('chunked');
        } else {
          res.writeHead(201, { 'X-Method': req.method });
          res.end('got:' + body);
        }
      });
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      http.get('http://127.0.0.1:' + port + '/chunked', (res) => {
        assert.strictEqual(res.statusCode, 200);
        let data = '';
        res.on('data', (c) => { data += c.toString(); });
        res.on('end', () => {
          assert.strictEqual(data, 'hello chunked');
          const req = http.request({ hostname: '127.0.0.1', port, path: '/post', method: 'POST' }, (res2) => {
            assert.strictEqual(res2.statusCode, 201);
            let d2 = '';
            res2.on('data', (c) => { d2 += c.toString(); });
            res2.on('end', () => { assert.strictEqual(d2, 'got:payload123'); srv.close(() => resolve()); });
          });
          req.on('error', reject);
          req.end('payload123');
        });
      }).on('error', reject);
    });
  });
  console.log('[PASS] http');

  const cert = '-----BEGIN CERTIFICATE-----\nMIIDCTCCAfGgAwIBAgIUIfVer7YFrinhOpCCNsCJdfKfuhcwDQYJKoZIhvcNAQEL\nBQAwFDESMBAGA1UEAwwJMTI3LjAuMC4xMB4XDTI2MTEyMTE0MDMwOVoXDTM2MTEx\nODE0MDMwOVowFDESMBAGA1UEAwwJMTI3LjAuMC4xMIIBIjANBgkqhkiG9w0BAQEF\nAAOCAQ8AMIIBCgKCAQEA9LwyYD4JVxyrOm25Rss451yUUZfPvsB1uMXdT41l1jDe\nzp6hl6qvgs5j0qTP8CY660AXR6jGFcUlnDraNxoPdvQTRCr5m8UXJtmoJhNuSqsd\n7j88svUxeZ9I6ZPSLuJZrm1Vc+4StcVT5snV50NHJ1Do4H+oTsrGvHT99b4k37al\nek6EzGAHyhjKcsYTMNLP6lKrBVcEn/rGAALD3osZr04PTyQvfDtrxpkEeOz9Uyds\nWq4mp0rD7e6XWcB+mmJFtkRTHiu8eycSYVlb8kprv8m8MjKXLIoeASmoiH8rH9i/\nNczXdxVXqYu/zASO1sOTsnfx7ARneGd/54+LtuQXwQIDAQABo1MwUTAdBgNVHQ4E\nFgQUo6GgMyqiyewoEP2xgykuCLKd4lowHwYDVR0jBBgwFoAUo6GgMyqiyewoEP2x\ngykuCLKd4lowDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOCAQEAZjrr\nVr++pdoGoVYUChs9I1o4/ezl13c+3GDczxaWvSnsF3KaeopZSQrMeTCmz0LFUYnJ\npbq+wN9CoF8n/az50vddBfgE1T/RxAvMtz/7soIlbd75I6tKYqjDBT9cnXvFVFXB\n9dAzySUCBUXvVelG4HLMog2jagigNeJDRKzQUV1zQkKy55CjrkC86O7z2BO/dHJh\nvnLXEnZes1LLgq3+NQYi9L82+LyWFKEueelEQ77AODfUqt1eIJXu9apqFLCl2f/7\ni3cC6j+yG85DRnaeJvyQM9MZVXnyR3GGsbz44aLpz0yvsn52/1m5uAS7KrNZufdo\nS3Dloe1EHGIi0JTtLA==\n-----END CERTIFICATE-----\n';
  const keyPem = '-----BEGIN PRIVATE KEY-----\nMIIEvwIBADANBgkqhkiG9w0BAQEFAASCBKkwggSlAgEAAoIBAQD0vDJgPglXHKs6\nbblGyzjnXJRRl8++wHW4xd1PjWXWMN7OnqGXqq+CzmPSpM/wJjrrQBdHqMYVxSWc\nOto3Gg929BNEKvmbxRcm2agmE25Kqx3uPzyy9TF5n0jpk9Iu4lmubVVz7hK1xVPm\nydXnQ0cnUOjgf6hOysa8dP31viTftqV6ToTMYAfKGMpyxhMw0s/qUqsFVwSf+sYA\nAsPeixmvTg9PJC98O2vGmQR47P1TJ2xarianSsPt7pdZwH6aYkW2RFMeK7x7JxJh\nWVvySmu/ybwyMpcsih4BKaiIfysf2L81zNd3FVepi7/MBI7Ww5Oyd/HsBGd4Z3/n\nj4u25BfBAgMBAAECggEACvf1VQlqvz/+b52z0Fey2vG0Bw0kBzNWg1vA3bwjXIxv\nq/iBmwvQFm98G1h+Jk/8U4dZk8FdcWPW2e/sUExndYgeZe98JO5aKYhXSC+WQZv2\nOTOV25pwJ3iLWsaghK/p346wZgP9TC7GIiGZJ+aExZ8TdN5b0340loUyzaUCP5F4\nW9xECJyT7ZNhhogcEGmeIxC1wSYpHmioqudHV8Pgn9ZikA558++9n2iVK+Sx+8vF\n1p96YqPKPDDVHtGz7gPwMdj3ULV7w0r1xamvscl7Ztikt6W9aYA9FQqgea52NqlH\nbi6inT1z7tDP0nwlQyPgMuSgd5T5ClJiU6GDTE+g/QKBgQD/BtJhmlB5kZEP6Lt2\ncY6n7L78klzexMF8zcQBrvlXidQRrrprNQcQOWRxwIoRr8NYUe5iopOfN6xE0TcJ\n/ExsNWXbjgwRTAaIk5L+ljbPOTWGYM2q5v0DPbgB94yT2JNsnV3Lr9zPwPP4NlWS\nTcl6tqIRkwK73La6vhgPHukSrQKBgQD1q1HJ6iARdwQistzID9klS2Yob82nKyTM\nKkDULgZiGmgnd31l2hFhh9PNAha2hGgCp9NPTkgpIwY5BuKulEqxD0pPEEhqr6Q5\n07+qhGSQL64cpeKY4rl7Tutig4fxR0V9LLl+yrkX3hG4nIzHIHx5yn+U+5oYnXZG\nepn8KY9P5QKBgQD0+q2f2qfRkBbkTHG//qfGAfMZFtQlnqYraFIQN/AHujvAXLNx\nBrhpSmiFqSo4gTnKnrG7iGb8fHN8i+kuK3GSRN06wkIvX3OrQO/kpZGzEEatdlI7\nCLclpOUc5prg7xv3K1gNsTsRS05RMoiTCSwxOD2JWko3And5/d+Iru2/5QKBgQDz\ndhjT9YZaSIx8pq1ORwZ3g0V2hXZVWNhazPT6UbJZvrnBgxVuvrHC6gzoek1wC7/Y\nAeHUEkxJGECuezhisutilTibKhPaRr6F4Gdt4U6X5eiy02LBCM+weAGl25v5bRxc\ndNpP4S+Vi6ocPmj1Xih9ukS9rKqGAmaYah/4WmeAUQKBgQD4bku9q4fSAEoQFseR\n3zGZIReyaH+SrGKx3MOCshyGn8dDWea6GVLigPSlcYYU8po2lkaOiQFrpOos1xuZ\npBrdTLQgwZMVPJjtQk+R8+haumFTBFfDY6qCNGsQQZcFJOtiUXQh8VGWbJBGH5wf\nudm/G7fqeOq1+c/a0DR/UYwCGg==\n-----END PRIVATE KEY-----\n';

  await new Promise((resolve, reject) => {
    const srv = tls.createServer({ cert, key: keyPem }, (sock) => {
      sock.on('data', (d) => { sock.end('tls:' + d.toString()); srv.close(); });
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const cli = tls.connect({ host: '127.0.0.1', port: srv.address().port, ca: cert }, () => {
        cli.write('hello-tls');
      });
      let out = '';
      cli.on('data', (d) => { out += d.toString(); });
      cli.on('end', () => { assert.strictEqual(out, 'tls:hello-tls'); resolve(); });
      cli.on('error', reject);
    });
  });
  console.log('[PASS] tls');

  await new Promise((resolve, reject) => {
    const srv = https.createServer({ cert, key: keyPem }, (req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('https-ok:' + req.url);
    });
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      https.get({ hostname: '127.0.0.1', port: srv.address().port, path: '/hello', ca: cert }, (res) => {
        assert.strictEqual(res.statusCode, 200);
        let body = '';
        res.on('data', (c) => { body += c.toString(); });
        res.on('end', () => { assert.strictEqual(body, 'https-ok:/hello'); srv.close(() => resolve()); });
      }).on('error', reject);
    });
  });
  console.log('[PASS] https');
  console.log('ALL TIER 3 TESTS PASSED');
}
runAsync().catch((err) => { console.error(err); process.exit(1); });
