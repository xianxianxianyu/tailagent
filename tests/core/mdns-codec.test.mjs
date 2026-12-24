import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeDnsPacket,
  DNS_CLASS_IN,
  DNS_TYPE_A,
  DNS_TYPE_PTR,
  DNS_TYPE_SRV,
  DNS_TYPE_TXT,
  encodeDnsPacket,
  parseTxtMap,
  TAILAGENT_SERVICE_TYPE,
} from '../../packages/core/lib/index.js';

test('Pure-JS DNS-SD/mDNS codec round-trips PTR, SRV, TXT, and A records', () => {
  const instance = `ta_1234567890abcdef1234.${TAILAGENT_SERVICE_TYPE}`;
  const target = 'ta_1234567890abcdef1234.local';
  const encoded = encodeDnsPacket({
    id: 0,
    flags: 0x8400,
    questions: [{ name: TAILAGENT_SERVICE_TYPE, type: DNS_TYPE_PTR, classCode: DNS_CLASS_IN }],
    answers: [
      {
        name: TAILAGENT_SERVICE_TYPE,
        type: DNS_TYPE_PTR,
        classCode: DNS_CLASS_IN,
        ttl: 120,
        data: { kind: 'ptr', target: instance },
      },
    ],
    additionals: [
      {
        name: instance,
        type: DNS_TYPE_SRV,
        classCode: 0x8001,
        ttl: 120,
        data: { kind: 'srv', priority: 0, weight: 0, port: 7420, target },
      },
      {
        name: instance,
        type: DNS_TYPE_TXT,
        classCode: 0x8001,
        ttl: 120,
        data: { kind: 'txt', entries: ['v=1', 'id=ta_1234567890abcdef1234', 'name=Mac Mini', 'agent=mac-mini', 'port=7420'] },
      },
      {
        name: target,
        type: DNS_TYPE_A,
        classCode: 0x8001,
        ttl: 120,
        data: { kind: 'a', address: '192.168.1.42' },
      },
    ],
  });

  const decoded = decodeDnsPacket(encoded);
  assert.equal(decoded.flags, 0x8400);
  assert.equal(decoded.questions.length, 1);
  assert.equal(decoded.questions[0].name, TAILAGENT_SERVICE_TYPE);
  assert.equal(decoded.answers[0].data.kind, 'ptr');
  assert.equal(decoded.answers[0].data.target, instance);

  const srv = decoded.additionals.find((r) => r.data.kind === 'srv');
  assert.ok(srv && srv.data.kind === 'srv');
  assert.equal(srv.data.port, 7420);
  assert.equal(srv.data.target, target);

  const txt = decoded.additionals.find((r) => r.data.kind === 'txt');
  assert.ok(txt && txt.data.kind === 'txt');
  const map = parseTxtMap(txt.data.entries);
  assert.equal(map.get('agent'), 'mac-mini');
  assert.equal(map.get('port'), '7420');

  const aRec = decoded.additionals.find((r) => r.data.kind === 'a');
  assert.ok(aRec && aRec.data.kind === 'a');
  assert.equal(aRec.data.address, '192.168.1.42');
});
