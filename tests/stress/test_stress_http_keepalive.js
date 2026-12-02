'use strict';
// HTTP keep-alive soak: 500 sequential/pipelined requests over a shared Agent.
const assert = require('assert');
const http = require('http');

const TOTAL = 500;
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain', 'Connection': 'keep-alive' });
  res.end('ok:' + req.url);
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  const agent = new http.Agent({ keepAlive: true, maxSockets: 4 });
  let completed = 0;

  function sendOne(idx) {
    const req = http.get({ host: '127.0.0.1', port, path: `/r/${idx}`, agent }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        assert.strictEqual(res.statusCode, 200);
        assert.strictEqual(body, `ok:/r/${idx}`);
        completed++;
        if (completed === TOTAL) {
          agent.destroy();
          server.close(() => {
            console.log(`PASS test_stress_http_keepalive (${completed} requests)`);
          });
        } else if (idx + 4 < TOTAL) {
          sendOne(idx + 4);
        }
      });
    });
    req.on('error', (err) => {
      console.error('HTTP soak error:', err);
      process.exit(1);
    });
  }

  for (let i = 0; i < 4; i++) sendOne(i);
});
