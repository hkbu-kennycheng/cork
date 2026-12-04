'use strict';

const assert = require('assert');

// 1. Prefix-only module check: bare require('quic') must fail
assert.throws(() => require('quic'), { code: 'MODULE_NOT_FOUND' });

const { listen, connect, QuicEndpoint, QuicSession, QuicStream, constants } = require('node:quic');
assert.strictEqual(typeof listen, 'function');
assert.strictEqual(typeof connect, 'function');
assert.strictEqual(typeof QuicEndpoint, 'function');
assert.strictEqual(typeof QuicSession, 'function');
assert.strictEqual(typeof QuicStream, 'function');
assert.strictEqual(constants.QUIC_ERROR_APPLICATION, 0);

async function testBidiUniAndDatagrams() {
  let receivedDatagram = null;
  let uniReceived = '';
  const serverSessions = [];

  const endpoint = await listen(
    (session) => {
      serverSessions.push(session);
      session.onstream = (stream) => {
        const chunks = [];
        stream.on('data', (c) => chunks.push(c));
        stream.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (stream.direction === 'bidi') {
            stream.end(`echo:${text}`);
          } else {
            uniReceived = text;
          }
        });
      };
      session.ondatagram = (dg) => {
        receivedDatagram = Buffer.from(dg).toString('utf8');
        session.sendDatagram(Buffer.from(`pong:${receivedDatagram}`));
      };
    },
    {
      alpn: ['h3', 'test-proto'],
      endpoint: { address: { address: '127.0.0.1', port: 0 } },
    }
  );

  assert.ok(endpoint instanceof QuicEndpoint);
  assert.ok(endpoint.address && endpoint.address.port > 0);

  const client = await connect(endpoint.address, { alpn: 'test-proto', servername: 'example.test' });
  assert.ok(client instanceof QuicSession);
  const opened = await client.opened;
  assert.strictEqual(opened.protocol, 'test-proto');
  assert.strictEqual(opened.servername, 'example.test');

  // Bidirectional stream echo
  const bidi = await client.openBidirectionalStream();
  assert.ok(bidi instanceof QuicStream);
  assert.strictEqual(bidi.direction, 'bidi');
  const bidiReply = await new Promise((resolve, reject) => {
    const chunks = [];
    bidi.on('data', (c) => chunks.push(c));
    bidi.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    bidi.on('error', reject);
    bidi.end('hello-quic');
  });
  assert.strictEqual(bidiReply, 'echo:hello-quic');

  // Unidirectional stream
  const uni = await client.openUnidirectionalStream();
  assert.strictEqual(uni.direction, 'uni');
  uni.end('one-way-msg');

  // Datagram round-trip
  const dgReply = await new Promise((resolve) => {
    client.ondatagram = (dg) => resolve(Buffer.from(dg).toString('utf8'));
    client.sendDatagram(Buffer.from('ping-dg'));
  });
  assert.strictEqual(receivedDatagram, 'ping-dg');
  assert.strictEqual(dgReply, 'pong:ping-dg');

  // Wait briefly for uni delivery
  await new Promise((r) => setTimeout(r, 40));
  assert.strictEqual(uniReceived, 'one-way-msg');

  await client.close();
  await endpoint.close();
}

async function testAlpnMismatch() {
  const endpoint = await listen(() => {}, {
    alpn: 'server-only-alpn',
    endpoint: { address: { address: '127.0.0.1', port: 0 } },
  });

  const client = await connect(endpoint.address, { alpn: 'client-other-alpn' });
  await assert.rejects(client.opened, (err) => err.code === 'ERR_QUIC_HANDSHAKE_FAILED');
  await endpoint.close();
}

async function testCallbackErrorPropagation() {
  const expectedErr = new Error('boom-onstream');
  let onErrorSeen = null;

  const endpoint = await listen(
    (session) => {
      session.onstream = () => {
        throw expectedErr;
      };
      session.onerror = (err) => {
        onErrorSeen = err;
      };
    },
    {
      alpn: 'err-test',
      endpoint: { address: { address: '127.0.0.1', port: 0 } },
    }
  );

  const client = await connect(endpoint.address, { alpn: 'err-test' });
  await client.opened;
  const st = client.createBidirectionalStream();
  st.end('trigger');

  await new Promise((r) => setTimeout(r, 60));
  assert.strictEqual(onErrorSeen, expectedErr);

  await client.close();
  await endpoint.close();
}

(async () => {
  await testBidiUniAndDatagrams();
  await testAlpnMismatch();
  await testCallbackErrorPropagation();
  console.log('ALL QUIC TESTS PASSED');
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
